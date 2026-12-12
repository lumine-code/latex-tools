const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

describe("LaTeX document command context", () => {
  let main, directory, editor, source, pdf;
  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
    const language = await lumine.packages.activatePackage("language-text");
    await language.resourceLoadPromise;
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "latex-document-command-")),
    );
    source = path.join(directory, "document.tex");
    pdf = source.replace(/\.tex$/, ".pdf");
    fs.writeFileSync(source, "source");
    fs.writeFileSync(pdf, "Owned inert PDF bytes");
    editor = await lumine.workspace.open(source);
    await lumine.packages.activatePackage("tasks");
    main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
    spyOn(main, "runCompilation").and.returnValue(true);
    spyOn(main, "cleanFile");
    spyOn(main, "_openPdfDirect").and.resolveTo();
  });
  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
    await lumine.packages.deactivatePackage("latex-tools");
    editor?.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    const owned = fs.realpathSync.native(directory);
    if (
      path.dirname(owned) !== fs.realpathSync.native(os.tmpdir()) ||
      !path.basename(owned).startsWith("latex-document-command-")
    )
      throw new Error("Unsafe fixture cleanup");
    fs.rmSync(owned, { recursive: true, force: true });
  });
  const pdfEvent = () => ({ context: { embeddedEditor: null, documentItem: { filePath: pdf } } });

  it("resolves a PDF's source without borrowing the active text editor", () => {
    const document = main.commandDocument(pdfEvent());
    expect(document.filePath).toBe(source);
    expect(document.editor).toBeNull();
    expect(document.pdf).toBe(true);
    expect(main.isCommandAvailable(pdfEvent(), "compile")).toBe(true);
  });
  it("keeps an explicitly empty context empty", async () => {
    expect(main.isCommandAvailable({ context: {} }, "compile")).toBe(false);
    await main.compile({ context: {} });
    expect(main.runCompilation).not.toHaveBeenCalled();
  });
  it("compiles the PDF's source through the ordinary compile command", async () => {
    await main.compile(pdfEvent());
    expect(main.runCompilation).toHaveBeenCalledOnceWith(source);
  });

  it("uses the renamed source in the PDF's window without scanning editors or resolving aliases", async () => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const pane = extra.getEditorContainer().getActivePane();
    const copy = await workspace.open(source, { pane });
    expect(copy).not.toBe(editor);
    expect(copy.getBuffer()).toBe(editor.getBuffer());
    const documentPane = pane.splitRight({ activate: false });
    const renamed = path.join(directory, "renamed.tex");
    editor.getBuffer().setPath(renamed);
    const context = {
      documentPane,
      documentItem: { filePath: renamed.replace(/\.tex$/, ".pdf") },
    };
    const scan = spyOn(workspace, "getTextEditors").and.callThrough();
    const resolve = spyOn(fs.realpathSync, "native").and.callThrough();
    const observe = spyOn(main, "setCompileOnSaveForFile");
    expect(main.editorForPath(renamed, context)).toBe(copy);
    expect(main.editorForPath(renamed, { documentPane: workspace.paneForItem(editor) })).toBe(
      editor,
    );
    main.disableCompileOnSave(copy.id);
    expect(observe).toHaveBeenCalledOnceWith(renamed, false);
    expect(scan).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    spyOn(main, "getRootFilePath").and.returnValue(renamed);
    spyOn(editor, "save").and.resolveTo();
    spyOn(copy, "getFileState").and.returnValue("modified");
    spyOn(copy, "save").and.resolveTo();
    await main.compile({ context });
    expect(copy.save).toHaveBeenCalledTimes(1);
    expect(editor.save).not.toHaveBeenCalled();
    expect(main.runCompilation).toHaveBeenCalledOnceWith(renamed);
  });

  it("looks up each included document by path without walking unrelated editors", () => {
    const root = path.join(directory, "main.tex");
    const chapters = Array.from({ length: 10 }, (_, index) => `chapter-${index}`);
    fs.writeFileSync(root, chapters.map((name) => `\\input{${name}}`).join("\n"));
    for (const name of chapters) fs.writeFileSync(path.join(directory, name + ".tex"), "text");
    const scan = spyOn(lumine.workspace, "getTextEditors").and.callThrough();
    const paths = spyOn(lumine.workspace, "getTextEditorsForPath").and.callThrough();
    expect(main.getDiagnosticPaths(root)).toHaveSize(chapters.length + 1);
    expect(paths.calls.count()).toBe(chapters.length + 1);
    expect(scan).not.toHaveBeenCalled();
  });

  it("finds the editor opened through a directory alias when Tasks supplies the physical path", () => {
    const real = path.join(directory, "actual");
    const alias = path.join(directory, "alias");
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, "chapter.tex"), "text");
    fs.symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
    try {
      editor.getBuffer().setPath(path.join(alias, "chapter.tex"));
      expect(main.editorForPath(path.join(real, "chapter.tex"))).toBe(editor);
    } finally {
      editor.getBuffer().setPath(source);
      fs.unlinkSync(alias);
    }
  });
  it("observes the PDF's source through the shared build service", () => {
    const observe = spyOn(main, "setCompileOnSaveForFile").and.returnValue(true);
    main.toggleCompileOnSave(pdfEvent());
    expect(observe).toHaveBeenCalledOnceWith(source, true, source);
  });
  it("uses the associated source for a renamed PDF even when a sibling TeX file exists", async () => {
    const published = path.join(directory, "published.pdf");
    fs.writeFileSync(published.replace(/\.pdf$/, ".tex"), "an unrelated sibling");
    main.buildService.associateArtifact({ providerId: "latex-tools", filePath: source }, published);
    const event = { context: { documentItem: { filePath: published } } };
    await main.compile(event);
    expect(main.runCompilation).toHaveBeenCalledOnceWith(source);
  });
  it("cleans the PDF's source through the ordinary stop-and-clean command", async () => {
    await main.killAndClean(pdfEvent());
    expect(main.cleanFile).toHaveBeenCalledOnceWith(source);
  });
  for (const outcome of ["confirmed stop", "unverified stop", "replacement build"]) {
    it(`handles a ${outcome} before cleaning the PDF's source`, async () => {
      let finish;
      const job = {
        state: "running",
        stop: jasmine.createSpy("stop"),
        completion: new Promise((resolve) => {
          finish = resolve;
        }),
      };
      const getJob = spyOn(main.buildService, "getJob").and.returnValue(job);
      const cleaning = main.killAndClean(pdfEvent());
      expect(job.stop).toHaveBeenCalledTimes(1);
      expect(main.cleanFile).not.toHaveBeenCalled();

      job.state = "cancelled";
      if (outcome === "unverified stop") job.terminationError = new Error("Unverified stop");
      if (outcome === "replacement build") getJob.and.returnValue({ state: "preparing" });
      finish();
      await cleaning;
      if (outcome === "confirmed stop") expect(main.cleanFile).toHaveBeenCalledOnceWith(source);
      else expect(main.cleanFile).not.toHaveBeenCalled();
    });
  }
  it("splits a PDF's source into its invoking pane", async () => {
    const event = pdfEvent();
    const pane = lumine.workspace.paneForItem(editor);
    event.context.documentPane = pane;
    const open = spyOn(lumine.workspace, "open").and.resolveTo({});
    await main.openDocumentPair(event);
    expect(open).toHaveBeenCalledOnceWith(source, {
      split: "left",
      pane,
      searchAllPanes: "window",
    });
  });
  it("splits a source's PDF into its invoking pane", async () => {
    const pane = lumine.workspace.paneForItem(editor);
    await main.openDocumentPair({
      context: { embeddedEditor: editor, documentItem: editor, documentPane: pane },
    });
    expect(main._openPdfDirect).toHaveBeenCalledOnceWith(
      pdf,
      { split: "right", pane, searchAllPanes: "window" },
      source,
    );
  });

  it("associates an existing PDF with its closed root when opened from a chapter", async () => {
    const chapter = path.join(directory, "chapter.tex");
    fs.writeFileSync(chapter, "% !TEX root = document.tex\nChapter\n");
    editor.destroy();
    const chapterEditor = await lumine.workspace.open(chapter);
    const associate = spyOn(main.buildService, "associateArtifact").and.returnValue(true);
    const open = spyOn(lumine.workspace, "open").and.callFake(() => {
      expect(associate).toHaveBeenCalledOnceWith(
        { providerId: "latex-tools", filePath: source },
        pdf,
      );
      return Promise.resolve({});
    });
    main._openPdfDirect.and.callThrough();
    try {
      expect(main.buildService.getJobs({ providerId: "latex-tools" })).toEqual([]);
      main.openPdf({ context: { embeddedEditor: chapterEditor, documentItem: chapterEditor } });
      await main._openPdfDirect.calls.mostRecent().returnValue;
      expect(open).toHaveBeenCalledOnceWith(pdf, { searchAllPanes: true });
    } finally {
      chapterEditor.destroy();
    }
  });
  it("uses the explicit document editor while another window is active", async () => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const other = lumine.workspace.buildTextEditor();
    extra.getEditorContainer().getActivePane().activateItem(other, { activatePane: true });
    expect(lumine.workspace.getActiveTextEditor()).toBe(other);
    await main.compile({ context: { embeddedEditor: editor, documentItem: editor } });
    expect(main.runCompilation).toHaveBeenCalledOnceWith(source);
  });
  it("uses an embedded document editor from command dispatch", async () => {
    const element = document.createElement("div");
    const item = {
      getTitle: () => "Embedded source",
      getElement: () => element,
      getActiveEmbeddedTextEditor: () => editor,
    };
    const pane = lumine.workspace.getActivePane();
    pane.activateItem(item);
    try {
      await lumine.commands.dispatch(element, "latex-tools:compile");
      expect(main.runCompilation).toHaveBeenCalledOnceWith(source);
    } finally {
      await pane.destroyItem(item);
    }
  });
});
