const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Emitter } = require("lumine");

describe("latex-tools automatic builds without a grammar", () => {
  let directory, filePath, editor, main, emitter, entry, previousPaths, previousFileTypes;
  beforeEach(async (t) => {
    previousPaths = lumine.project.getPaths();
    previousFileTypes = lumine.config.get("core.customFileTypes");
    const language = await lumine.packages.activatePackage("language-text");
    await language.resourceLoadPromise;
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "latex-tools-none-")));
    filePath = path.join(directory, "source.tex");
    fs.writeFileSync(filePath, "source\n");
    lumine.project.setPaths([directory]);
    editor = await lumine.workspace.open(filePath);
    editor.setGrammar(lumine.grammars.grammarForScopeName("text.plain"));
    await editor.getBuffer().getFileWatchStartPromise();
    await lumine.packages.activatePackage("tasks");
    const pkg = await lumine.packages.activatePackage("latex-tools");
    main = pkg.mainModule;
    emitter = new Emitter();
    t.mock.method(
      lumine.fileWatchClient,
      "watchFile",
      (
        (value) => () =>
          value
      )({
        ready: Promise.resolve(),
        closed: Promise.resolve(),
        onDidChange: (callback) => emitter.on("change", callback),
        onDidInvalidate: (callback) => emitter.on("invalidate", callback),
        onDidError: (callback) => emitter.on("error", callback),
        dispose() {
          emitter.dispose();
        },
      }),
    );
    assert.equal(main.setCompileOnSaveForFile(filePath, true), true);
    entry = [...main.buildService.observed.values()].find((item) => item.filePath === filePath);
    await entry.observation.ready;
    await entry.observation.hasChanges();
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("latex-tools");
    editor?.destroy();
    lumine.project.setPaths(previousPaths);
    if (previousFileTypes === undefined) lumine.config.unset("core.customFileTypes");
    else lumine.config.set("core.customFileTypes", previousFileTypes);
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.unlinkSync(path.join(directory, "source.tex"));
    // Windows can keep a directory handle briefly after watcher teardown.
    // Only remove the empty test directory, and surface any persistent error.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rmdir(directory);
        break;
      } catch (error) {
        if (error.code !== "EBUSY" || attempt >= 10) throw error;
        await timeoutPromise(50);
      }
    }
  });

  async function settleObservation() {
    await entry.observation.hasChanges();
    await timeoutPromise(200);
  }

  it("cancels queued automatic compilation and resumes after a new change with a restored grammar", async (t) => {
    const compile = t.mock.method(main.buildService, "run", () => {});
    const grammar = editor.getGrammar();
    fs.writeFileSync(filePath, "queued source revision\n");
    emitter.emit("change", []);
    editor.setGrammar(lumine.grammars.nullGrammar);
    await settleObservation();
    assert.equal(compile.mock.callCount(), 0);
    fs.writeFileSync(filePath, "source changed while None is selected\n");
    emitter.emit("invalidate");
    await settleObservation();
    assert.equal(compile.mock.callCount(), 0);
    assert.equal(main.isCompileOnSaveEnabledForFile(editor.getPath()), true);
    editor.setGrammar(grammar);
    fs.writeFileSync(filePath, "new source revision after grammar restoration\n");
    emitter.emit("change", []);
    await conditionPromise(
      () => compile.mock.callCount() === 1,
      "a new source revision to compile",
    );
    assert.equal(compile.mock.callCount(), 1);
  });
  it("lets build cancel a pending automatic job when None is selected", () => {
    const filePath = editor.getPath();
    const job = main.buildService.run({ providerId: "latex-tools", filePath, reason: "save" });
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(job.state, "cancelled");
    assert.equal(main.isCompileOnSaveEnabledForFile(filePath), true);
  });

  it("respects closed None file associations and an open explicit grammar choice", async (t) => {
    const compile = t.mock.method(main.buildService, "run", () => {});
    const grammar = editor.getGrammar();
    const extension = path.extname(editor.getPath()).slice(1);
    lumine.config.set("core.customFileTypes", {
      [lumine.grammars.nullGrammar.scopeName]: [extension],
    });
    editor.setGrammar(grammar);
    fs.writeFileSync(filePath, "source revision with an explicit grammar\n");
    emitter.emit("change", []);
    await conditionPromise(
      () => compile.mock.callCount() === 1,
      "an explicit grammar to allow compilation",
    );
    assert.equal(compile.mock.callCount(), 1);
    compile.mock.resetCalls();
    editor.destroy();
    fs.writeFileSync(filePath, "source revision while the closed file uses None\n");
    emitter.emit("change", []);
    await settleObservation();
    assert.equal(compile.mock.callCount(), 0);
  });

  it("does not discover roots while querying a suspended document", (t) => {
    editor.setGrammar(lumine.grammars.nullGrammar);
    const discover = t.mock.method(
      main,
      "getRootFilePath",
      (
        (value) => () =>
          value
      )(editor.getPath()),
    );
    require("../../lib/document-analysis").rootForDocument(main, editor.getPath());
    main.getBuildState(editor.getPath());
    main.checkBuildStatus(editor.getPath());
    assert.equal(discover.mock.callCount(), 0);
  });

  it("checks all matching views for None without enumerating other documents", async (t) => {
    const pane = lumine.workspace.paneForItem(editor).splitRight({ activate: false });
    const copy = await lumine.workspace.open(filePath, { pane });
    try {
      assert.notEqual(copy, editor);
      const { allowsAutomaticBuild } = require("../../lib/document-analysis");
      const grammar = editor.getGrammar();
      const viewGrammar = t.mock.method(
        copy,
        "getGrammar",
        (
          (value) => () =>
            value
        )(lumine.grammars.nullGrammar),
      );
      const scan = t.mock.method(lumine.workspace, "getTextEditors");
      assert.equal(allowsAutomaticBuild(filePath), false);
      viewGrammar.mock.mockImplementation(() => grammar);
      assert.equal(allowsAutomaticBuild(filePath), true);
      assert.equal(scan.mock.callCount(), 0);
    } finally {
      copy.destroy();
    }
  });

  it("does not automatically compile a child whose root uses None", async (t) => {
    const rootPath = path.join(directory, "root.tex");
    fs.writeFileSync(rootPath, "root source\n");
    const rootEditor = await lumine.workspace.open(rootPath);
    try {
      rootEditor.setGrammar(lumine.grammars.nullGrammar);
      t.mock.method(main, "getRootFilePath", () => rootPath);
      const compile = t.mock.method(main.buildService, "run", () => {});
      fs.writeFileSync(filePath, "child source revision while its root uses None\n");
      emitter.emit("change", []);
      await settleObservation();
      assert.equal(compile.mock.callCount(), 0);
    } finally {
      rootEditor.destroy();
      fs.unlinkSync(rootPath);
    }
  });
});
