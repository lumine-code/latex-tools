const { afterEach, beforeEach, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { Disposable, Emitter } = require("lumine");

describe("LaTeX source controls in Breadcrumbs", () => {
  let main, directory, source, root, editor, pane;
  const row = (owner = pane) =>
    owner.getElement().querySelector(".breadcrumbs-primary .latex-tools-breadcrumb-controls");
  const button = (action, owner) => row(owner).querySelector(`[data-action="${action}"]`);

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    directory = await fs.realpath(globalThis.createTempDirectory("latex-controls-"));
    source = path.join(directory, "chapter.tex");
    root = path.join(directory, "main.tex");
    await fs.writeFile(root, "\\documentclass{article}\n");
    await fs.writeFile(source, "% !TEX root = main.tex\nChapter\n");
    main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
    editor = await lumine.workspace.open(source);
    pane = lumine.workspace.paneForItem(editor);
  });

  afterEach(async () => {
    lumine.config.unset("breadcrumbs.enabled");
    await lumine.packages.deactivatePackage("latex-tools");
    await lumine.packages.deactivatePackage("breadcrumbs");
    for (const item of lumine.workspace.getTextEditors()) item.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  it("uses the top row only for TeX sources and keeps root discovery cold", async (t) => {
    const resolve = t.mock.method(main, "getRootFilePath");
    const discover = t.mock.method(main, "getRootFilePathAsync");
    await lumine.packages.activatePackage("breadcrumbs");
    assert.deepEqual(
      Array.from(row().children, (control) => control.dataset.action),
      ["compile", "interrupt", "toggle-compile-on-save", "open-pdf", "split-pdf-source", "synctex"],
    );
    for (const control of row().children) {
      assert.ok(control.matches("button.breadcrumbs-button[aria-label]"));
      assert.ok(control.querySelector('svg.breadcrumbs-control-icon[aria-hidden="true"] path'));
    }
    for (const name of ["main.pdf", "other.txt"]) {
      editor.getBuffer().setPath(path.join(directory, name));
      assert.equal(row(), null);
    }
    editor.getBuffer().setPath(path.join(directory, "renamed.TEX"));
    assert.ok(row());
    assert.equal(resolve.mock.callCount(), 0);
    assert.equal(discover.mock.callCount(), 0);
  });

  it("reflects an observed root discovered outside the toolbar and forgets it on Save As", async () => {
    await lumine.packages.activatePackage("tasks");
    await lumine.packages.activatePackage("breadcrumbs");
    const toggle = button("toggle-compile-on-save");
    assert.ok(main.setCompileOnSaveForFile(root, true, root));
    try {
      assert.equal(toggle.getAttribute("aria-pressed"), "false");
      assert.equal(await main.getRootFilePathAsync(source), root);
      assert.equal(toggle.getAttribute("aria-pressed"), "true");
      editor.getBuffer().setPath(path.join(directory, "standalone.tex"));
      assert.ok(toggle === button("toggle-compile-on-save"), "kept buttons for a new TeX path");
      assert.equal(toggle.getAttribute("aria-pressed"), "false");
    } finally {
      main.setCompileOnSaveForFile(root, false, root);
      await lumine.packages.deactivatePackage("tasks");
    }
  });

  it("follows the clicked chapter's root, build and observation in an inactive split", async (t) => {
    await lumine.packages.activatePackage("breadcrumbs");
    const other = await lumine.workspace.open(root, { split: "right" });
    const split = lumine.workspace.paneForItem(other);
    const events = new Emitter();
    let job, observed;
    const tasks = main.consumeTasks({
      registerProvider: () => new Disposable(),
      onDidChangeJob: (fn) => events.on("job", fn),
      onDidChangeArtifactTargets: () => new Disposable(),
      onDidChangeObserved: (fn) => events.on("watch", fn),
      getObserved: () => (observed ? [observed] : []),
      getJob: ({ filePath }) => (job?.filePath === filePath ? job : null),
      run(target) {
        job = { ...target, state: "running" };
        events.emit("job", job);
      },
      stop(target) {
        assert.equal(target.filePath, root);
        job.state = "cancelled";
        events.emit("job", job);
      },
      setObserved(target, enabled) {
        observed = enabled ? target : null;
        events.emit("watch", target);
        return true;
      },
    });
    t.after(() => {
      tasks.dispose();
      events.dispose();
    });
    const dispatch = t.mock.method(lumine.commands, "dispatch");
    const click = async (action) => {
      button(action).click();
      const call = dispatch.mock.calls.at(-1);
      assert.ok(call.arguments[0] === editor.getElement(), "command targets the chapter");
      assert.equal(call.arguments[1], `latex-tools:${action}`);
      await call.result;
    };
    await waitForFrames(() => !button("compile").disabled);
    await click("compile");
    assert.equal(job.filePath, root);
    await waitForFrames(() => !button("interrupt").disabled);
    assert.equal(button("compile").disabled, true);
    assert.equal(button("interrupt", split).disabled, false);
    await click("interrupt");
    await waitForFrames(() => !button("compile").disabled);
    assert.equal(button("interrupt").disabled, true);
    const watched = (owner) => button("toggle-compile-on-save", owner).getAttribute("aria-pressed");
    await click("toggle-compile-on-save");
    assert.equal(observed.filePath, root);
    await waitForFrames(() => watched() === "true" && watched(split) === "true");
    await click("toggle-compile-on-save");
    await waitForFrames(() => watched() === "false");
    assert.ok(split.isActive(), "the other split retained focus");
  });

  it("disposes retired controls and opens the correct PDF after package restart", async (t) => {
    await fs.writeFile(path.join(directory, "main.pdf"), "Inert PDF fixture");
    await lumine.packages.activatePackage("breadcrumbs");
    const hidden = button("open-pdf");
    lumine.config.set("breadcrumbs.enabled", false);
    lumine.config.set("breadcrumbs.enabled", true);
    const retired = button("open-pdf");
    await lumine.packages.unloadPackage("latex-tools");
    assert.equal(row(), null);
    const restarted = (await lumine.packages.activatePackage("latex-tools")).mainModule;
    const open = t.mock.method(restarted, "_openPdfDirect", async () => {});
    const sync = t.mock.method(restarted, "syncToPdf", async () => null);
    pane.splitRight({ items: [lumine.workspace.buildTextEditor()] }).activate();
    const dispatch = t.mock.method(lumine.commands, "dispatch");
    hidden.click();
    retired.click();
    assert.equal(dispatch.mock.callCount(), 0);
    for (const action of ["open-pdf", "split-pdf-source", "synctex"]) {
      button(action).click();
      await dispatch.mock.calls.at(-1).result;
    }
    assert.equal(open.mock.callCount(), 2);
    for (const call of open.mock.calls)
      assert.equal(call.arguments[0], path.join(directory, "main.pdf"));
    assert.ok(open.mock.calls[1].arguments[1].pane === pane, "split belongs to the source pane");
    assert.equal(open.mock.calls[1].arguments[1].split, "right");
    assert.equal(sync.mock.calls[0].arguments[0], source);
  });
});
