const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const fs = require("fs");
const os = require("os");

describe("latex-tools", () => {
  let workspaceElement, mainModule, tempDirs;

  function makeTempDir() {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "latex-tools-spec-")));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(async () => {
    const language = await lumine.packages.activatePackage("language-text");
    await language.resourceLoadPromise;
    tempDirs = [];
    workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);
    await lumine.packages.activatePackage("tasks");
    const pack = await lumine.packages.activatePackage("latex-tools");
    mainModule = pack.mainModule;
  });

  afterEach(async () => {
    mainModule.clearCompileOnSaveFiles();
    await lumine.fileWatchClient.settlePendingTeardown();
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("command registration", () => {
    it("registers the workspace commands", () => {
      const commands = lumine.commands
        .findCommands({ target: workspaceElement })
        .map((command) => command.name);
      for (const name of [
        "latex-tools:global-rc",
        "latex-tools:observed-files",
        "latex-tools:clear-all-observed-files",
      ]) {
        assert.ok(commands.includes(name));
      }
    });

    it("registers the build commands on latex editors", async () => {
      const editor = await lumine.workspace.open();
      const editorElement = lumine.views.getView(editor);
      editorElement.dataset.grammar = "text tex latex";
      const commands = lumine.commands
        .findCommands({ target: editorElement })
        .map((command) => command.name);
      for (const name of [
        "latex-tools:compile",
        "latex-tools:open-pdf",
        "latex-tools:open-pdf-external",
        "latex-tools:clean",
        "latex-tools:clean-linter",
        "latex-tools:interrupt",
        "latex-tools:interrupt-all",
        "latex-tools:kill-and-clean",
        "latex-tools:toggle-compile-on-save",
        "latex-tools:synctex",
      ]) {
        assert.ok(commands.includes(name));
      }
    });
  });

  describe("provided synchronization service", () => {
    it("exposes only SyncTeX while the shared build service owns compilation", () => {
      assert.deepEqual(Object.keys(mainModule.provideSynctex()).sort(), [
        "syncToPdf",
        "syncToSource",
      ]);
      assert.ok(mainModule.buildService);
    });
  });

  describe("root document resolution", () => {
    it("resolves the root from a magic comment", () => {
      const dir = makeTempDir();
      const rootFile = path.join(dir, "root.tex");
      const childFile = path.join(dir, "child.tex");
      fs.writeFileSync(rootFile, "\\documentclass{article}\\begin{document}\\end{document}");
      fs.writeFileSync(childFile, "% !TEX root = root.tex\nSome content\n");
      assert.equal(mainModule.resolveTexRoot(childFile), rootFile);
    });

    it("follows a chain of root directives for compile-on-save and disables it from the chapter", () => {
      const directory = makeTempDir();
      const root = path.join(directory, "root.tex");
      const chapter = path.join(directory, "chapter.tex");
      fs.writeFileSync(root, "\\documentclass{article}\n");
      fs.writeFileSync(path.join(directory, "section.tex"), "% !TEX root = root.tex\n");
      fs.writeFileSync(chapter, "% !TEX root = section.tex\n");
      assert.equal(mainModule.getRootFilePath(chapter), root);
      assert.equal(mainModule.setCompileOnSaveForFile(chapter, true), true);
      assert.deepEqual(mainModule.getCompileOnSaveFiles(), [root]);
      assert.equal(mainModule.setCompileOnSaveForFile(chapter, false), true);
      assert.deepEqual(mainModule.getCompileOnSaveFiles(), []);
    });

    it("resolves the root by scanning for including documents", () => {
      const dir = makeTempDir();
      const rootFile = path.join(dir, "main.tex");
      const childFile = path.join(dir, "chapter.tex");
      fs.writeFileSync(
        rootFile,
        "\\documentclass{article}\\begin{document}\\input{chapter}\\end{document}",
      );
      fs.writeFileSync(childFile, "Chapter content\n");
      assert.equal(mainModule.resolveTexRoot(childFile), rootFile);
    });

    it("falls back to the file itself for standalone documents", () => {
      const dir = makeTempDir();
      const file = path.join(dir, "solo.tex");
      fs.writeFileSync(file, "\\documentclass{article}\\begin{document}\\end{document}");
      assert.equal(mainModule.resolveTexRoot(file), file);
      assert.equal(mainModule.getPdfPathForFile(file), file.replace(/\.tex$/, ".pdf"));
    });
  });

  describe("PDF document compilation", () => {
    it("compiles an existing source without an open editor", async (t) => {
      const directory = makeTempDir();
      const sourceFile = path.join(directory, "document.tex");
      fs.writeFileSync(sourceFile, "content");
      const event = {
        context: { documentItem: { filePath: sourceFile.replace(/\.tex$/, ".pdf") } },
      };
      t.mock.method(lumine.workspace, "getActiveTextEditor", () => null);
      t.mock.method(mainModule, "checkBuildStatus", () => false);
      t.mock.method(mainModule, "runCompilation", () => {});

      await mainModule.compile(event);

      assert.ok(
        mainModule.runCompilation.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [sourceFile]),
        ),
      );
    });

    it("recreates a removed child before resolving and saving its root", async (t) => {
      const directory = makeTempDir();
      const childFile = path.join(directory, "child.tex");
      const rootFile = path.join(directory, "root.tex");
      fs.writeFileSync(rootFile, "root before save");
      const event = {
        context: { documentItem: { filePath: childFile.replace(/\.tex$/, ".pdf") } },
      };
      t.mock.method(lumine.workspace, "getActiveTextEditor", () => null);

      let finishRootSave;
      const childEditor = {
        isDestroyed: () => false,
        getPath: () => childFile,
        getFileState: () => "removed",
        save: t.mock.fn(async () => {
          fs.writeFileSync(childFile, "% !TEX root = root.tex\nchild");
        }),
      };
      const rootEditor = {
        isDestroyed: () => false,
        getPath: () => rootFile,
        getFileState: () => "modified",
        save: t.mock.fn(
          () =>
            new Promise((resolve) => {
              finishRootSave = resolve;
            }),
        ),
      };
      t.mock.method(lumine.workspace, "getTextEditorsForPath", (file) =>
        [childEditor, rootEditor].filter((editor) => editor.getPath() === file),
      );
      t.mock.method(mainModule, "checkBuildStatus", () => false);
      t.mock.method(mainModule, "runCompilation", () => {});

      const compiling = mainModule.compile(event);
      await Promise.resolve();
      await Promise.resolve();
      assert.ok(childEditor.save.mock.callCount() > 0);
      assert.ok(rootEditor.save.mock.callCount() > 0);
      assert.equal(mainModule.runCompilation.mock.callCount(), 0);

      finishRootSave();
      await compiling;
      assert.ok(
        mainModule.runCompilation.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [rootFile]),
        ),
      );
    });
  });

  describe("forward SyncTeX", () => {
    let sourceEditor, opener;

    afterEach(() => {
      opener?.dispose();
      opener = null;
      sourceEditor?.destroy();
    });

    async function prepareView(t, { whenReady = async () => {}, open = (item) => item } = {}) {
      const sourceFile = path.join(makeTempDir(), "document.tex");
      const pdfFile = sourceFile.replace(/\.tex$/, ".pdf");
      fs.writeFileSync(sourceFile, "source");
      const workspace = lumine.workspace;
      sourceEditor = await workspace.open(sourceFile);
      const sourcePane = workspace.paneForItem(sourceEditor);
      t.mock.method(
        workspace,
        "getFocusedWindow",
        (
          (value) => () =>
            value
        )(sourcePane.getContainer().getWindow()),
      );
      const sourceView = lumine.views.getView(sourceEditor);
      const focusSource = t.mock.method(sourceView, "focus", () => {});
      const viewer = {
        element: document.createElement("div"),
        getPath: () => pdfFile,
        getURI: () => pdfFile,
        whenReady: t.mock.fn(whenReady),
        scrollToPosition: t.mock.fn(),
      };
      opener = workspace.addPathOpener({
        id: "spec-synctex-viewer",
        label: "SyncTeX test viewer",
        canOpen: (candidate) => candidate === pdfFile,
        open: () => open(viewer),
      });
      return { workspace, sourcePane, focusSource, viewer, pdfFile };
    }

    it("displays the exact first page beside the source and keeps source focus", async (t) => {
      const { workspace, sourcePane, focusSource, viewer, pdfFile } = await prepareView(t);
      t.mock.method(
        mainModule,
        "syncToPdf",
        (
          (value) => () =>
            value
        )(Promise.resolve({ pdfPath: pdfFile, page: 1, x: 12, y: 34 })),
      );

      await mainModule.synctex();

      assert.equal(workspace.getActivePane(), sourcePane);
      assert.equal(workspace.paneForItem(viewer), sourcePane.findRightmostSibling());
      assert.ok(viewer.whenReady.mock.callCount() > 0);
      const [page, x, y, { signal }] = viewer.scrollToPosition.mock.calls.at(-1).arguments;
      assert.deepEqual([page, x, y], [1, 12, 34]);
      assert.equal(typeof signal.addEventListener, "function");
      assert.ok(focusSource.mock.callCount() > 0);
    });

    it("retires the earlier lookup without waiting for its late result", async (t) => {
      const { viewer, pdfFile } = await prepareView(t);
      const earlier = Promise.withResolvers();
      const sync = t.mock.method(
        mainModule,
        "syncToPdf",
        (
          (values) => () =>
            values.shift()
        )([earlier.promise, Promise.resolve({ pdfPath: pdfFile, page: 2, x: 12, y: 34 })]),
      );
      const first = mainModule.synctex();
      const firstSignal = sync.mock.calls.at(-1).arguments[3].signal;
      const second = mainModule.synctex();
      await Promise.all([first, second]);
      assert.equal(firstSignal.aborted, true);
      earlier.resolve({ pdfPath: pdfFile, page: 1, x: 0, y: 0 });
      await flushMicrotasks();
      assert.equal(viewer.scrollToPosition.mock.callCount(), 1);
      assert.equal(viewer.scrollToPosition.mock.calls.at(-1).arguments[0], 2);
    });

    it("abandons a pending viewer readiness wait after focus moves to another pane", async (t) => {
      const readiness = Promise.withResolvers();
      const waiting = Promise.withResolvers();
      const { workspace, sourcePane, focusSource, viewer, pdfFile } = await prepareView(t, {
        whenReady: () => {
          waiting.resolve();
          return readiness.promise;
        },
      });
      const otherPane = sourcePane.splitDown({ activate: false });
      t.mock.method(
        mainModule,
        "syncToPdf",
        (
          (value) => () =>
            Promise.resolve(value)
        )({ pdfPath: pdfFile, page: 1, x: 12, y: 34 }),
      );
      const syncing = mainModule.synctex();
      try {
        await waiting.promise;
        otherPane.activate();
        await syncing;
        readiness.resolve();
        await flushMicrotasks();
        assert.equal(workspace.getActivePane(), otherPane);
        assert.equal(viewer.scrollToPosition.mock.callCount(), 0);
        assert.equal(focusSource.mock.callCount(), 0);
      } finally {
        readiness.resolve();
        await syncing;
      }
    });

    it("leaves the selected pane alone when an obsolete PDF opener finally returns", async (t) => {
      const opening = Promise.withResolvers();
      const opened = Promise.withResolvers();
      const { workspace, sourcePane, focusSource, viewer, pdfFile } = await prepareView(t, {
        open: () => {
          opening.resolve();
          return opened.promise;
        },
      });
      const otherPane = sourcePane.splitDown({ activate: false });
      t.mock.method(
        mainModule,
        "syncToPdf",
        (
          (value) => () =>
            Promise.resolve(value)
        )({ pdfPath: pdfFile, page: 1, x: 12, y: 34 }),
      );
      const syncing = mainModule.synctex();
      try {
        await opening.promise;
        otherPane.activate();
        await syncing;
        opened.resolve(viewer);
        await flushMicrotasks();
        assert.equal(workspace.getActivePane(), otherPane);
        assert.equal(workspace.paneForItem(viewer), undefined);
        assert.equal(focusSource.mock.callCount(), 0);
      } finally {
        opened.resolve(viewer);
        await syncing;
      }
    });
  });

  describe("compile-on-save observation", () => {
    it("delegates observed files and their events to the build service", () => {
      const dir = makeTempDir();
      const file = path.join(dir, "doc.tex");
      fs.writeFileSync(file, "\\documentclass{article}");

      const changes = [];
      const disposable = mainModule.buildService.onDidChangeObserved((data) => changes.push(data));

      assert.equal(mainModule.setCompileOnSaveForFile(file, true), true);
      assert.equal(mainModule.isCompileOnSaveEnabledForFile(file), true);
      assert.deepEqual(mainModule.getCompileOnSaveFiles(), [path.resolve(file)]);

      // Enabling twice is a no-op.
      assert.equal(mainModule.setCompileOnSaveForFile(file, true), false);

      assert.equal(mainModule.setCompileOnSaveForFile(file, false), true);
      assert.equal(mainModule.isCompileOnSaveEnabledForFile(file), false);
      assert.deepEqual(mainModule.getCompileOnSaveFiles(), []);

      assert.deepEqual(
        changes.map((c) => c.enabled),
        [true, false],
      );
      disposable.dispose();
    });

    it("rejects non-tex files", () => {
      assert.equal(mainModule.setCompileOnSaveForFile("/tmp/doc.txt", true), false);
      assert.equal(mainModule.isCompileOnSaveEnabledForFile("/tmp/doc.txt"), false);
    });
  });

  describe("clean command", () => {
    it("removes auxiliary files but keeps source and PDF", () => {
      const dir = makeTempDir();
      const write = (name) => fs.writeFileSync(path.join(dir, name), "x");
      write("doc.tex");
      write("doc.pdf");
      write("doc.aux");
      write("doc.log");
      write("doc.out");
      write("other.aux");

      mainModule.cleanFile(path.join(dir, "doc.tex"));

      const remaining = fs.readdirSync(dir).sort();
      assert.deepEqual(remaining, ["doc.pdf", "doc.tex", "other.aux"]);
    });
  });

  describe("log parser", () => {
    let parser;

    beforeEach(() => {
      const LogParser = require("../../lib/log-parser");
      parser = new LogParser();
    });

    it("parses fatal errors with line context", () => {
      const log = [
        "This is pdfTeX, Version 3.14",
        "! Undefined control sequence.",
        "l.5 \\badcommand",
        "",
      ].join("\n");
      const messages = parser.parse(log, "/proj/doc.tex");
      assert.equal(messages.length, 1);
      assert.equal(messages[0].severity, "error");
      assert.equal(messages[0].excerpt, "Undefined control sequence.");
      assert.equal(messages[0].location.position.start.row, 4);
    });

    it("parses file:line:message errors", () => {
      const log = [
        "This is pdfTeX, Version 3.14",
        "./doc.tex:12: Undefined control sequence.",
        "",
      ].join("\n");
      const messages = parser.parse(log, "/proj/doc.tex");
      assert.equal(messages.length, 1);
      assert.equal(messages[0].severity, "error");
      assert.equal(messages[0].location.position.start.row, 11);
      assert.equal(messages[0].location.fullPath, path.resolve("/proj", "./doc.tex"));
    });

    it("parses package warnings with input line numbers", () => {
      const log = [
        "This is pdfTeX, Version 3.14",
        "Package hyperref Warning: Token not allowed on input line 42",
        "",
      ].join("\n");
      const messages = parser.parse(log, "/proj/doc.tex");
      assert.equal(messages.length, 1);
      assert.equal(messages[0].severity, "warning");
      assert.ok(messages[0].excerpt.includes("Package hyperref"));
      assert.equal(messages[0].location.position.start.row, 41);
    });

    it("parses overfull box messages as info", () => {
      const log = [
        "This is pdfTeX, Version 3.14",
        "Overfull \\hbox (12.0pt too wide) in paragraph at lines 8--9",
        "",
      ].join("\n");
      const messages = parser.parse(log, "/proj/doc.tex");
      assert.equal(messages.length, 1);
      assert.equal(messages[0].severity, "info");
      assert.equal(messages[0].location.position.start.row, 7);
      assert.equal(messages[0].location.position.end.row, 8);
    });

    it("parses package info messages as hints", () => {
      const log = [
        "This is pdfTeX, Version 3.14",
        "Package hyperref Info: Option 'colorlinks' set on input line 6",
        "",
      ].join("\n");
      const messages = parser.parse(log, "/proj/doc.tex");
      assert.equal(messages.length, 1);
      assert.equal(messages[0].severity, "hint");
      assert.ok(messages[0].excerpt.includes("Package hyperref"));
      assert.equal(messages[0].location.position.start.row, 5);
    });

    it("computes statistics across severities", () => {
      const log = [
        "This is pdfTeX, Version 3.14",
        "! Some error.",
        "",
        "LaTeX Warning: Reference undefined on input line 3",
        "",
        "Overfull \\hbox (1.0pt too wide) at lines 4--4",
        "",
        "Package geometry Info: Driver auto-setting on input line 5",
        "",
      ].join("\n");
      parser.parse(log, "/proj/doc.tex");
      const stats = parser.getStatistics();
      assert.equal(stats.errors, 1);
      assert.equal(stats.warnings, 1);
      assert.equal(stats.info, 1);
      assert.equal(stats.hints, 1);
    });
  });

  describe("utils", () => {
    const { detectEngineFromMagicComment, detectRootFromMagicComment, matchesPattern } = require(
      path.join(__dirname, "../..", "lib", "utils"),
    );

    it("detects the engine magic comment", () => {
      const dir = makeTempDir();
      const file = path.join(dir, "doc.tex");
      fs.writeFileSync(file, "% !TEX program = xelatex\n\\documentclass{article}\n");
      assert.equal(detectEngineFromMagicComment(file), "xelatex");
    });

    it("ignores unknown engines and missing comments", () => {
      const dir = makeTempDir();
      const file = path.join(dir, "doc.tex");
      fs.writeFileSync(file, "% !TEX program = tectonic\n\\documentclass{article}\n");
      assert.equal(detectEngineFromMagicComment(file), null);
      fs.writeFileSync(file, "\\documentclass{article}\n");
      assert.equal(detectEngineFromMagicComment(file), null);
      assert.equal(detectEngineFromMagicComment(path.join(dir, "missing.tex")), null);
    });

    it("detects the root magic comment and appends .tex when missing", () => {
      const dir = makeTempDir();
      const file = path.join(dir, "child.tex");
      fs.writeFileSync(file, "% !TEX root = ../main\n");
      assert.equal(detectRootFromMagicComment(file), path.resolve(dir, "..", "main.tex"));
    });

    it("matches wildcard clean patterns", () => {
      assert.equal(matchesPattern("doc.aux", "*.aux", "doc"), true);
      assert.equal(matchesPattern("doc.bcf-junk", "*.bcf*", "doc"), true);
      assert.equal(matchesPattern("doc.tex", "*.aux", "doc"), false);
      assert.equal(matchesPattern("doc.mtc3", "{basename}.mtc?", "doc"), true);
    });
  });

  describe("diagnostics collected by build", () => {
    it("retains detailed log ranges and applies the LaTeX verbosity policy", () => {
      const file = path.join(makeTempDir(), "document.tex");
      fs.writeFileSync(file, "\\documentclass{article}\n");
      fs.writeFileSync(
        file.replace(/\.tex$/, ".log"),
        [
          "This is pdfTeX",
          "LaTeX Warning: Reference undefined on input line 3",
          "",
          "Overfull \\hbox (1.0pt too wide) at lines 4--4",
          "",
          "Package geometry Info: Driver auto-setting on input line 5",
          "",
        ].join("\n"),
      );
      const { diagnosticsFor, snapshotDiagnostics } = require("../../lib/latex-target");
      const result = { code: 0, plan: { diagnosticSnapshot: snapshotDiagnostics(file) } };
      lumine.config.set("latex-tools.outputVerbosity", "default");
      assert.deepEqual(
        diagnosticsFor(file, result).map((message) => message.severity),
        ["warning"],
      );
      lumine.config.set("latex-tools.outputVerbosity", "extended");
      const messages = diagnosticsFor(file, result);
      assert.deepEqual(
        messages.map((message) => message.severity),
        ["warning", "info", "hint"],
      );
      assert.equal(messages[0].location.file, file);
      assert.equal(messages[0].reference.file, file.replace(/\.tex$/, ".log"));
    });
  });
});
