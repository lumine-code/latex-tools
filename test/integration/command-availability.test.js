const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
describe("latex-tools command availability", () => {
  let main, editor, active;
  const can = (name) =>
    lumine.commands.canDispatch(lumine.workspace.getElement(), "latex-tools:" + name);
  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("tasks");
    main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
    active = new Set();
    t.mock.method(main, "checkBuildStatus", (file) => active.has(file));
    t.mock.method(main, "getActiveBuilds", () => [...active]);
  });
  afterEach(async () => {
    editor?.destroy();
    await lumine.packages.deactivatePackage("latex-tools");
  });
  it("keeps setup and view openers available in an empty workspace", () => {
    for (const name of [
      "compile",
      "interrupt",
      "interrupt-all",
      "toggle-compile-on-save",
      "clear-all-observed-files",
      "clean-linter",
    ])
      assert.equal(can(name), false);
    assert.equal(can("observed-files"), true);
    assert.equal(can("global-rc"), true);
  });
  it("uses only cached file and process metadata for document actions", async (t) => {
    editor = await lumine.workspace.open();
    assert.equal(can("compile"), false);
    editor.getBuffer().setPath(path.join(process.cwd(), "availability.tex"));
    const source = editor.getPath();
    const expensive = t.mock.method(main, "getRootFilePath", () => {
      throw new Error("availability must stay passive");
    });
    const text = t.mock.method(editor, "getText");
    assert.equal(can("compile"), true);
    assert.equal(can("interrupt"), false);
    const buildPath = path.join(process.cwd(), "root.tex");
    main.commandRoots.set(source, buildPath);
    active.add(buildPath);
    assert.equal(can("compile"), false);
    assert.equal(can("interrupt"), true);
    assert.equal(can("interrupt-all"), true);
    assert.equal(can("toggle-compile-on-save"), true);
    assert.equal(expensive.mock.callCount(), 0);
    assert.equal(text.mock.callCount(), 0);
    assert.equal(main.observedFilesList, null);
    t.mock.method(
      main,
      "getCompileOnSaveFiles",
      (
        (value) => () =>
          value
      )([source]),
    );
    assert.equal(can("clear-all-observed-files"), true);
    editor.getBuffer().setPath(path.join(process.cwd(), "unrelated.txt"));
    assert.equal(can("compile"), false);
    assert.equal(can("interrupt"), false);
  });
  it("does not borrow another window's source for an explicitly empty context", async () => {
    editor = await lumine.workspace.open();
    editor.getBuffer().setPath(path.join(process.cwd(), "availability.tex"));
    assert.equal(
      main.isCommandAvailable({ target: lumine.workspace.getElement(), context: {} }, "compile"),
      false,
    );
  });

  it("cancels compilation when its source closes during the save", async (t) => {
    editor = await lumine.workspace.open();
    editor.getBuffer().setPath(path.join(process.cwd(), "delayed.tex"));
    editor.setText("unsaved source");
    let finish;
    const saved = new Promise((resolve) => {
      finish = resolve;
    });
    t.mock.method(editor, "save", () => saved);
    const root = t.mock.method(main, "getRootFilePath", () => {
      throw new Error("closed source must not resolve a root");
    });
    const build = t.mock.method(main, "runCompilation", () => {});
    const pending = main.compile({ target: editor.getElement() });
    editor.destroy();
    finish();
    await pending;
    assert.equal(root.mock.callCount(), 0);
    assert.equal(build.mock.callCount(), 0);
  });

  it("cancels compilation when the root changes path during its save", async (t) => {
    editor = await lumine.workspace.open();
    editor.getBuffer().setPath(path.join(process.cwd(), "child.tex"));
    const root = await lumine.workspace.open();
    const rootPath = path.join(process.cwd(), "root.tex");
    root.getBuffer().setPath(rootPath);
    root.setText("modified root");
    let finish;
    const saved = new Promise((resolve) => {
      finish = resolve;
    });
    t.mock.method(root, "save", () => saved);
    t.mock.method(main, "getRootFilePath", () => rootPath);
    main.checkBuildStatus.mock.mockImplementation(() => false);
    const build = t.mock.method(main, "runCompilation", () => {});
    try {
      const pending = main.compile({ target: editor.getElement() });
      assert.ok(root.save.mock.callCount() > 0);
      root.getBuffer().setPath(path.join(process.cwd(), "renamed.tex"));
      finish();
      await pending;
      assert.equal(build.mock.callCount(), 0);
    } finally {
      root.destroy();
    }
  });

  it("starts only one document build after concurrent source saves finish", async (t) => {
    editor = await lumine.workspace.open();
    const filePath = path.join(process.cwd(), "status.tex");
    editor.getBuffer().setPath(filePath);
    editor.setText("modified source");
    let finish;
    const saved = new Promise((resolve) => {
      finish = resolve;
    });
    t.mock.method(editor, "save", () => saved);
    t.mock.method(
      main,
      "commandDocument",
      (
        (value) => () =>
          value
      )({ filePath }),
    );
    t.mock.method(main, "getRootFilePath", () => filePath);
    main.checkBuildStatus.mock.mockImplementation(() => active.has(filePath));
    const build = t.mock.method(main, "runCompilation", () => active.add(filePath));
    const pending = [main.compile(), main.compile()];
    assert.equal(build.mock.callCount(), 0);
    finish();
    await Promise.all(pending);
    assert.deepEqual(
      build.mock.calls.map((call) => call.arguments),
      [[filePath]],
    );
  });
});
