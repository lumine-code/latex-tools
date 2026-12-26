const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const childProcess = require("node:child_process");

describe("LaTeX document cleanup scope", () => {
  let directory, editor, projectPaths;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    const spawn = childProcess.spawn;
    t.mock.method(childProcess, "spawn", (command, ...args) => {
      if (/^latexmk(?:\.exe)?$/i.test(path.basename(command)))
        throw new Error("No compiler in cleanup fixtures");
      return spawn.call(childProcess, command, ...args);
    });
    t.mock.method(childProcess, "execFileSync", () => {
      throw new Error("No external executable in cleanup fixtures");
    });
    if (lumine.packages.isPackageActive("latex-tools"))
      await lumine.packages.deactivatePackage("latex-tools");
    if (lumine.packages.isPackageLoaded("latex-tools"))
      await lumine.packages.unloadPackage("latex-tools");
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "latex-clean-scope-")),
    );
    projectPaths = lumine.project.getPaths();
    lumine.project.setPaths([directory]);
    for (const name of ["first.tex", "second.tex"])
      fs.writeFileSync(path.join(directory, name), "\\documentclass{article}\n");
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("tasks");
    await lumine.packages.activatePackage("latex-tools");
    lumine.config.unset("latex-tools.cleanExtensions");
    editor = await lumine.workspace.open(path.join(directory, "first.tex"));
  });

  afterEach(async () => {
    editor?.destroy();
    if (lumine.packages.isPackageActive("latex-tools"))
      await lumine.packages.deactivatePackage("latex-tools");
    if (lumine.packages.isPackageLoaded("latex-tools"))
      await lumine.packages.unloadPackage("latex-tools");
    lumine.project.setPaths(projectPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    if (directory) {
      const resolved = fs.realpathSync.native(directory);
      const relative = path.relative(fs.realpathSync.native(os.tmpdir()), resolved);
      if (
        !relative ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      )
        throw new Error("Unsafe cleanup fixture path");
      fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
    directory = editor = projectPaths = null;
  });

  function writeAuxiliaries(extension) {
    for (const basename of ["first", "second"])
      fs.writeFileSync(path.join(directory, `${basename}.${extension}`), "owned auxiliary");
  }

  function clean(command = "clean") {
    return lumine.commands.dispatch(lumine.workspace.getElement(), `latex-tools:${command}`);
  }

  it("keeps another document's bibliography and minitoc files with default patterns", async () => {
    writeAuxiliaries("bcf-SAVE-ERROR");
    writeAuxiliaries("mtc0");
    await clean();
    for (const extension of ["bcf-SAVE-ERROR", "mtc0"]) {
      assert.equal(fs.existsSync(path.join(directory, `first.${extension}`)), false);
      assert.equal(fs.existsSync(path.join(directory, `second.${extension}`)), true);
    }
    assert.equal(fs.existsSync(editor.getPath()), true);
  });

  it("retains document-scoped ordinary extension cleanup", async () => {
    writeAuxiliaries("aux");
    await clean();
    assert.equal(fs.existsSync(path.join(directory, "first.aux")), false);
    assert.equal(fs.existsSync(path.join(directory, "second.aux")), true);
  });

  it("removes bibliography files once despite overlapping default patterns", async (t) => {
    writeAuxiliaries("bcf");
    writeAuxiliaries("bcf-SAVE-ERROR");
    const unlink = t.mock.method(fs, "unlinkSync");
    const success = t.mock.method(lumine.notifications, "addSuccess");
    const warning = t.mock.method(lumine.notifications, "addWarning");

    await clean();

    assert.deepEqual(
      unlink.mock.calls.map((call) => call.arguments),
      [[path.join(directory, "first.bcf")], [path.join(directory, "first.bcf-SAVE-ERROR")]],
    );
    assert.deepEqual(
      success.mock.calls.map((call) => call.arguments),
      [
        [
          "Cleaned 2 auxiliary file(s)",
          {
            detail: "first.bcf\nfirst.bcf-SAVE-ERROR",
            detailCollapsed: true,
            dismissable: true,
          },
        ],
      ],
    );
    assert.equal(warning.mock.callCount(), 0);
    for (const extension of ["bcf", "bcf-SAVE-ERROR"]) {
      assert.equal(fs.existsSync(path.join(directory, `first.${extension}`)), false);
      assert.equal(fs.existsSync(path.join(directory, `second.${extension}`)), true);
    }
  });

  it("deduplicates wildcard matches before ordinary extension matches", async (t) => {
    writeAuxiliaries("bcf");
    lumine.config.set("latex-tools.cleanExtensions", ["{basename}.bcf*", "{basename}.*", "bcf"]);
    const unlink = t.mock.method(fs, "unlinkSync");
    const warning = t.mock.method(lumine.notifications, "addWarning");

    await clean();

    assert.deepEqual(
      unlink.mock.calls.map((call) => call.arguments),
      [[path.join(directory, "first.bcf")]],
    );
    assert.equal(warning.mock.callCount(), 0);
    assert.equal(fs.existsSync(editor.getPath()), true);
  });

  it("reports an actual deletion failure once when patterns overlap", async (t) => {
    writeAuxiliaries("bcf");
    const unlink = t.mock.method(
      fs,
      "unlinkSync",
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })(Object.assign(new Error("Permission denied"), { code: "EACCES" })),
    );
    const warning = t.mock.method(lumine.notifications, "addWarning");

    await clean();

    assert.deepEqual(
      unlink.mock.calls.map((call) => call.arguments),
      [[path.join(directory, "first.bcf")]],
    );
    assert.deepEqual(
      warning.mock.calls.map((call) => call.arguments),
      [
        [
          "Failed to delete 1 file(s)",
          {
            detail: "first.bcf",
            detailCollapsed: false,
            dismissable: true,
          },
        ],
      ],
    );
    assert.equal(fs.existsSync(path.join(directory, "first.bcf")), true);
  });

  it("preserves a user's explicitly configured directory-wide wildcard", async () => {
    writeAuxiliaries("bcf-SAVE-ERROR");
    lumine.config.set("latex-tools.cleanExtensions", ["*.bcf*"]);
    await clean();
    assert.equal(fs.existsSync(path.join(directory, "first.bcf-SAVE-ERROR")), false);
    assert.equal(fs.existsSync(path.join(directory, "second.bcf-SAVE-ERROR")), false);
  });

  for (const command of ["clean", "kill-and-clean"]) {
    it(`waits to ${command} until another Tasks manager releases the output locks`, async (t) => {
      const { mainModule: main } = lumine.packages.getActivePackage("latex-tools");
      const service = main.buildService;
      const other = new service.constructor();
      const acquire = t.mock.method(service, "withOutputLocks");
      const { outputLocksFor } = require("../../lib/latex-target");
      const paths = await outputLocksFor(editor.getPath(), new AbortController().signal);
      const locked = Promise.withResolvers();
      const release = Promise.withResolvers();
      const holding = other.withOutputLocks(paths, async () => {
        locked.resolve();
        await release.promise;
      });
      const auxiliary = path.join(directory, "first.aux");
      fs.writeFileSync(auxiliary, "intermediate output");
      let cleanup;
      try {
        await locked.promise;
        cleanup = clean(command);
        await conditionPromise(
          () => acquire.mock.callCount() === 1,
          "cleanup to request the locks",
        );
        assert.equal(fs.readFileSync(auxiliary, "utf8"), "intermediate output");
      } finally {
        release.resolve();
        await holding;
        await cleanup;
        other.dispose();
      }
      assert.equal(fs.existsSync(auxiliary), false);
    });
  }

  it("withdraws both cleanup commands when Tasks is inactive", async () => {
    writeAuxiliaries("aux");
    await lumine.packages.deactivatePackage("tasks");
    const workspace = lumine.workspace.getElement();
    assert.equal(lumine.commands.canDispatch(workspace, "latex-tools:clean"), false);
    assert.equal(lumine.commands.canDispatch(workspace, "latex-tools:kill-and-clean"), false);
    assert.equal(fs.existsSync(path.join(directory, "first.aux")), true);
  });

  it("cancels a cleanup waiting for the locks when its package deactivates", async (t) => {
    const service = lumine.packages.getActivePackage("latex-tools").mainModule.buildService;
    const entered = Promise.withResolvers();
    t.mock.method(service, "withOutputLocks", (_paths, _callback, { signal }) => {
      entered.resolve(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    writeAuxiliaries("aux");
    const cleaning = clean();
    const signal = await entered.promise;
    await lumine.packages.deactivatePackage("latex-tools");
    await cleaning;
    assert.equal(signal.aborted, true);
    assert.equal(fs.existsSync(path.join(directory, "first.aux")), true);
  });
});
