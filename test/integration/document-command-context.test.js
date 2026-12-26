const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

describe("LaTeX document command context", () => {
  let main, directory, editor, source, pdf;
  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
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
    t.mock.method(main, "runCompilation", () => true);
    t.mock.method(main, "cleanFile", () => {});
    t.mock.method(main, "_openPdfDirect", async () => {});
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
    assert.equal(document.filePath, source);
    assert.equal(document.editor, null);
    assert.equal(document.pdf, true);
    assert.equal(main.isCommandAvailable(pdfEvent(), "compile"), true);
  });
  it("keeps an explicitly empty context empty", async () => {
    assert.equal(main.isCommandAvailable({ context: {} }, "compile"), false);
    await main.compile({ context: {} });
    assert.equal(main.runCompilation.mock.callCount(), 0);
  });
  it("compiles the PDF's source through the ordinary compile command", async () => {
    await main.compile(pdfEvent());
    assert.deepEqual(
      main.runCompilation.mock.calls.map((call) => call.arguments),
      [[source]],
    );
  });

  it("uses the renamed source in the PDF's window without scanning editors or resolving aliases", async (t) => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const pane = extra.getEditorContainer().getActivePane();
    const copy = await workspace.open(source, { pane });
    assert.notEqual(copy, editor);
    assert.equal(copy.getBuffer(), editor.getBuffer());
    const documentPane = pane.splitRight({ activate: false });
    const renamed = path.join(directory, "renamed.tex");
    editor.getBuffer().setPath(renamed);
    const context = {
      documentPane,
      documentItem: { filePath: renamed.replace(/\.tex$/, ".pdf") },
    };
    const scan = t.mock.method(workspace, "getTextEditors");
    const resolve = t.mock.method(fs.realpathSync, "native");
    const observe = t.mock.method(main, "setCompileOnSaveForFile", () => {});
    assert.equal(main.editorForPath(renamed, context), copy);
    assert.equal(
      main.editorForPath(renamed, { documentPane: workspace.paneForItem(editor) }),
      editor,
    );
    main.disableCompileOnSave(copy.id);
    assert.deepEqual(
      observe.mock.calls.map((call) => call.arguments),
      [[renamed, false]],
    );
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(resolve.mock.callCount(), 0);
    t.mock.method(main, "getRootFilePath", () => renamed);
    t.mock.method(editor, "save", async () => {});
    t.mock.method(copy, "getFileState", () => "modified");
    t.mock.method(copy, "save", async () => {});
    await main.compile({ context });
    assert.equal(copy.save.mock.callCount(), 1);
    assert.equal(editor.save.mock.callCount(), 0);
    assert.deepEqual(
      main.runCompilation.mock.calls.map((call) => call.arguments),
      [[renamed]],
    );
  });

  it("looks up each included document by path without walking unrelated editors", (t) => {
    const root = path.join(directory, "main.tex");
    const chapters = Array.from({ length: 10 }, (_, index) => `chapter-${index}`);
    fs.writeFileSync(root, chapters.map((name) => `\\input{${name}}`).join("\n"));
    for (const name of chapters) fs.writeFileSync(path.join(directory, name + ".tex"), "text");
    const scan = t.mock.method(lumine.workspace, "getTextEditors");
    const paths = t.mock.method(lumine.workspace, "getTextEditorsForPath");
    assert.equal(
      ((item) => item.size ?? item.length ?? Object.keys(item).length)(
        main.getDiagnosticPaths(root),
      ),
      chapters.length + 1,
    );
    assert.equal(paths.mock.callCount(), chapters.length + 1);
    assert.equal(scan.mock.callCount(), 0);
  });

  it("finds the editor opened through a directory alias when Tasks supplies the physical path", () => {
    const real = path.join(directory, "actual");
    const alias = path.join(directory, "alias");
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, "chapter.tex"), "text");
    fs.symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
    try {
      editor.getBuffer().setPath(path.join(alias, "chapter.tex"));
      assert.equal(main.editorForPath(path.join(real, "chapter.tex")), editor);
    } finally {
      editor.getBuffer().setPath(source);
      fs.unlinkSync(alias);
    }
  });
  it("observes the PDF's source through the shared build service", (t) => {
    const observe = t.mock.method(main, "setCompileOnSaveForFile", () => true);
    main.toggleCompileOnSave(pdfEvent());
    assert.deepEqual(
      observe.mock.calls.map((call) => call.arguments),
      [[source, true, source]],
    );
  });
  it("uses the associated source for a renamed PDF even when a sibling TeX file exists", async () => {
    const published = path.join(directory, "published.pdf");
    fs.writeFileSync(published.replace(/\.pdf$/, ".tex"), "an unrelated sibling");
    main.buildService.associateArtifact({ providerId: "latex-tools", filePath: source }, published);
    const event = { context: { documentItem: { filePath: published } } };
    await main.compile(event);
    assert.deepEqual(
      main.runCompilation.mock.calls.map((call) => call.arguments),
      [[source]],
    );
  });
  it("cleans the PDF's source through the ordinary stop-and-clean command", async () => {
    await main.killAndClean(pdfEvent());
    assert.deepEqual(
      main.cleanFile.mock.calls.map((call) => call.arguments),
      [[source]],
    );
  });
  for (const outcome of ["confirmed stop", "unverified stop", "replacement build"]) {
    it(`handles a ${outcome} before cleaning the PDF's source`, async (t) => {
      let finish;
      const job = {
        state: "running",
        stop: t.mock.fn(),
        completion: new Promise((resolve) => {
          finish = resolve;
        }),
      };
      const getJob = t.mock.method(main.buildService, "getJob", () => job);
      const cleaning = main.killAndClean(pdfEvent());
      assert.equal(job.stop.mock.callCount(), 1);
      assert.equal(main.cleanFile.mock.callCount(), 0);

      job.state = "cancelled";
      if (outcome === "unverified stop") job.terminationError = new Error("Unverified stop");
      if (outcome === "replacement build")
        getJob.mock.mockImplementation(
          (
            (value) => () =>
              value
          )({ state: "preparing" }),
        );
      finish();
      await cleaning;
      if (outcome === "confirmed stop")
        assert.deepEqual(
          main.cleanFile.mock.calls.map((call) => call.arguments),
          [[source]],
        );
      else assert.equal(main.cleanFile.mock.callCount(), 0);
    });
  }
  it("splits a PDF's source into its invoking pane", async (t) => {
    const event = pdfEvent();
    const pane = lumine.workspace.paneForItem(editor);
    event.context.documentPane = pane;
    const open = t.mock.method(
      lumine.workspace,
      "open",
      (
        (value) => () =>
          Promise.resolve(value)
      )({}),
    );
    await main.openDocumentPair(event);
    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [
        [
          source,
          {
            split: "left",
            pane,
            searchAllPanes: "window",
          },
        ],
      ],
    );
  });
  it("splits a source's PDF into its invoking pane", async () => {
    const pane = lumine.workspace.paneForItem(editor);
    await main.openDocumentPair({
      context: { embeddedEditor: editor, documentItem: editor, documentPane: pane },
    });
    assert.deepEqual(
      main._openPdfDirect.mock.calls.map((call) => call.arguments),
      [[pdf, { split: "right", pane, searchAllPanes: "window" }, source]],
    );
  });

  it("associates an existing PDF with its closed root when opened from a chapter", async (t) => {
    const chapter = path.join(directory, "chapter.tex");
    fs.writeFileSync(chapter, "% !TEX root = document.tex\nChapter\n");
    editor.destroy();
    const chapterEditor = await lumine.workspace.open(chapter);
    const associate = t.mock.method(main.buildService, "associateArtifact", () => true);
    const open = t.mock.method(lumine.workspace, "open", () => {
      assert.deepEqual(
        associate.mock.calls.map((call) => call.arguments),
        [[{ providerId: "latex-tools", filePath: source }, pdf]],
      );
      return Promise.resolve({});
    });
    main._openPdfDirect.mock.restore();
    const showing = t.mock.method(main, "_openPdfDirect");
    try {
      assert.deepEqual(main.buildService.getJobs({ providerId: "latex-tools" }), []);
      main.openPdf({ context: { embeddedEditor: chapterEditor, documentItem: chapterEditor } });
      await showing.mock.calls.at(-1).result;
      assert.deepEqual(
        open.mock.calls.map((call) => call.arguments),
        [[pdf, { searchAllPanes: true }]],
      );
    } finally {
      chapterEditor.destroy();
    }
  });
  it("uses the explicit document editor while another window is active", async () => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const other = lumine.workspace.buildTextEditor();
    extra.getEditorContainer().getActivePane().activateItem(other, { activatePane: true });
    assert.equal(lumine.workspace.getActiveTextEditor(), other);
    await main.compile({ context: { embeddedEditor: editor, documentItem: editor } });
    assert.deepEqual(
      main.runCompilation.mock.calls.map((call) => call.arguments),
      [[source]],
    );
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
      assert.deepEqual(
        main.runCompilation.mock.calls.map((call) => call.arguments),
        [[source]],
      );
    } finally {
      await pane.destroyItem(item);
    }
  });
});
