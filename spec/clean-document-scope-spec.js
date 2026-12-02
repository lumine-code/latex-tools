const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const childProcess = require("node:child_process");

describe("LaTeX document cleanup scope", () => {
  let directory, editor, projectPaths;

  beforeEach(async () => {
    jasmine.useRealClock();
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      spyOn(lumine.shell, method).and.resolveTo();
    spyOn(lumine.application, "openWindow").and.resolveTo();
    const spawn = childProcess.spawn;
    spyOn(childProcess, "spawn").and.callFake((command, ...args) => {
      if (/^latexmk(?:\.exe)?$/i.test(path.basename(command)))
        throw new Error("No compiler in cleanup fixtures");
      return spawn.call(childProcess, command, ...args);
    });
    spyOn(childProcess, "execFileSync").and.throwError(
      "No external executable in cleanup fixtures",
    );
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
    jasmine.attachToDOM(lumine.workspace.getElement());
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
      expect(fs.existsSync(path.join(directory, `first.${extension}`))).toBeFalse();
      expect(fs.existsSync(path.join(directory, `second.${extension}`))).toBeTrue();
    }
    expect(fs.existsSync(editor.getPath())).toBeTrue();
  });

  it("retains document-scoped ordinary extension cleanup", async () => {
    writeAuxiliaries("aux");
    await clean();
    expect(fs.existsSync(path.join(directory, "first.aux"))).toBeFalse();
    expect(fs.existsSync(path.join(directory, "second.aux"))).toBeTrue();
  });

  it("removes bibliography files once despite overlapping default patterns", async () => {
    writeAuxiliaries("bcf");
    writeAuxiliaries("bcf-SAVE-ERROR");
    const unlink = spyOn(fs, "unlinkSync").and.callThrough();
    const success = spyOn(lumine.notifications, "addSuccess").and.callThrough();
    const warning = spyOn(lumine.notifications, "addWarning").and.callThrough();

    await clean();

    expect(unlink.calls.allArgs()).toEqual([
      [path.join(directory, "first.bcf")],
      [path.join(directory, "first.bcf-SAVE-ERROR")],
    ]);
    expect(success).toHaveBeenCalledOnceWith("Cleaned 2 auxiliary file(s)", {
      detail: "first.bcf\nfirst.bcf-SAVE-ERROR",
      detailCollapsed: true,
      dismissable: true,
    });
    expect(warning).not.toHaveBeenCalled();
    for (const extension of ["bcf", "bcf-SAVE-ERROR"]) {
      expect(fs.existsSync(path.join(directory, `first.${extension}`))).toBeFalse();
      expect(fs.existsSync(path.join(directory, `second.${extension}`))).toBeTrue();
    }
  });

  it("deduplicates wildcard matches before ordinary extension matches", async () => {
    writeAuxiliaries("bcf");
    lumine.config.set("latex-tools.cleanExtensions", ["{basename}.bcf*", "{basename}.*", "bcf"]);
    const unlink = spyOn(fs, "unlinkSync").and.callThrough();
    const warning = spyOn(lumine.notifications, "addWarning").and.callThrough();

    await clean();

    expect(unlink).toHaveBeenCalledOnceWith(path.join(directory, "first.bcf"));
    expect(warning).not.toHaveBeenCalled();
    expect(fs.existsSync(editor.getPath())).toBeTrue();
  });

  it("reports an actual deletion failure once when patterns overlap", async () => {
    writeAuxiliaries("bcf");
    const unlink = spyOn(fs, "unlinkSync").and.throwError(
      Object.assign(new Error("Permission denied"), { code: "EACCES" }),
    );
    const warning = spyOn(lumine.notifications, "addWarning").and.callThrough();

    await clean();

    expect(unlink).toHaveBeenCalledOnceWith(path.join(directory, "first.bcf"));
    expect(warning).toHaveBeenCalledOnceWith("Failed to delete 1 file(s)", {
      detail: "first.bcf",
      detailCollapsed: false,
      dismissable: true,
    });
    expect(fs.existsSync(path.join(directory, "first.bcf"))).toBeTrue();
  });

  it("preserves a user's explicitly configured directory-wide wildcard", async () => {
    writeAuxiliaries("bcf-SAVE-ERROR");
    lumine.config.set("latex-tools.cleanExtensions", ["*.bcf*"]);
    await clean();
    expect(fs.existsSync(path.join(directory, "first.bcf-SAVE-ERROR"))).toBeFalse();
    expect(fs.existsSync(path.join(directory, "second.bcf-SAVE-ERROR"))).toBeFalse();
  });

  for (const command of ["clean", "kill-and-clean"]) {
    it(`waits to ${command} until another Tasks manager releases the output locks`, async () => {
      const { mainModule: main } = lumine.packages.getActivePackage("latex-tools");
      const service = main.buildService;
      const other = new service.constructor();
      const acquire = spyOn(service, "withOutputLocks").and.callThrough();
      const { outputLocksFor } = require("../lib/latex-target");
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
        await conditionPromise(() => acquire.calls.count() === 1, "cleanup to request the locks");
        expect(fs.readFileSync(auxiliary, "utf8")).toBe("intermediate output");
      } finally {
        release.resolve();
        await holding;
        await cleanup;
        other.dispose();
      }
      expect(fs.existsSync(auxiliary)).toBeFalse();
    });
  }

  it("withdraws both cleanup commands when Tasks is inactive", async () => {
    writeAuxiliaries("aux");
    await lumine.packages.deactivatePackage("tasks");
    const workspace = lumine.workspace.getElement();
    expect(lumine.commands.canDispatch(workspace, "latex-tools:clean")).toBeFalse();
    expect(lumine.commands.canDispatch(workspace, "latex-tools:kill-and-clean")).toBeFalse();
    expect(fs.existsSync(path.join(directory, "first.aux"))).toBeTrue();
  });

  it("cancels a cleanup waiting for the locks when its package deactivates", async () => {
    const service = lumine.packages.getActivePackage("latex-tools").mainModule.buildService;
    const entered = Promise.withResolvers();
    spyOn(service, "withOutputLocks").and.callFake((_paths, _callback, { signal }) => {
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
    expect(signal.aborted).toBeTrue();
    expect(fs.existsSync(path.join(directory, "first.aux"))).toBeTrue();
  });
});
