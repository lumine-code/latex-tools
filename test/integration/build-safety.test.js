const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("child_process");

describe("LaTeX cleanup and SyncTeX data safety", () => {
  let main, directory, nodePath;
  beforeEach(async (t) => {
    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, name, async () => {});
    await lumine.packages.deactivatePackage("latex-tools");
    if (lumine.packages.getLoadedPackage("latex-tools"))
      await lumine.packages.unloadPackage("latex-tools");
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "latex-owned-build-"));
    nodePath = cp
      .execFileSync("node", ["-p", "process.execPath"], {
        encoding: "utf8",
        windowsHide: true,
      })
      .trim();
    await lumine.packages.activatePackage("tasks");
    main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("latex-tools");
    const owned = fs.realpathSync(directory);
    const temporary = fs.realpathSync(os.tmpdir());
    const relative = path.relative(temporary, owned);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Unsafe owned scratch cleanup");
    // Windows may briefly retain the copied SyncTeX executable after the
    // child exits. Retry only the checked private fixture root.
    fs.rmSync(owned, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("preserves source and PDF when simple clean extensions name them", () => {
    const source = path.join(directory, "document.tex");
    const pdf = path.join(directory, "document.pdf");
    const auxiliary = path.join(directory, "document.aux");
    for (const file of [source, pdf, auxiliary]) fs.writeFileSync(file, "owned contents");
    lumine.config.set("latex-tools.cleanExtensions", ["tex", "pdf", "aux"]);
    main.cleanFile(source);
    assert.equal(fs.existsSync(source), true);
    assert.equal(fs.existsSync(pdf), true);
    assert.equal(fs.existsSync(auxiliary), false);
  });

  it("preserves uppercase source/output in a wildcard clean and removes only auxiliaries", () => {
    const source = path.join(directory, "document.tex");
    for (const name of ["document.tex", "document.TEX", "document.PDF", "document.aux"])
      fs.writeFileSync(path.join(directory, name), "owned contents");
    lumine.config.set("latex-tools.cleanExtensions", ["{basename}.*"]);
    main.cleanFile(source);
    assert.equal(fs.existsSync(path.join(directory, "document.TEX")), true);
    assert.equal(fs.existsSync(path.join(directory, "document.PDF")), true);
    assert.equal(fs.existsSync(path.join(directory, "document.aux")), false);
  });

  function configureSyncTex(source) {
    const binary = path.join(
      directory,
      process.platform === "win32" ? "custom-sync.exe" : "custom-sync",
    );
    if (process.platform === "win32") fs.copyFileSync(nodePath, binary);
    else {
      // Homebrew Node loads a sibling libnode dylib. Keep that interpreter
      // in place and forward each literal argument through the owned launcher.
      const quotedNode = "'" + nodePath.replace(/'/g, "'\\''") + "'";
      fs.writeFileSync(binary, `#!/bin/sh\nexec ${quotedNode} "$@"\n`, { mode: 0o755 });
    }
    const shim = path.join(directory, "synctex-shim.cjs");
    fs.writeFileSync(shim, source);
    lumine.config.set("latex-tools.synctexPath", binary);
    const previous = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `--require=${JSON.stringify(shim)}`;
    return () => {
      if (previous === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previous;
    };
  }

  it("runs the configured SyncTeX binary with one literal PDF argument", async (t) => {
    const receipt = path.join(directory, "arguments.json");
    const source = path.join(directory, "source & document.tex");
    const pdf = path.join(
      directory,
      process.platform === "win32"
        ? "output & document.pdf"
        : 'output " $(owned-literal) & document.pdf',
    );
    fs.writeFileSync(pdf.replace(/\.pdf$/, ".synctex.gz"), "owned synchronization marker");
    const restore = configureSyncTex(
      `require("node:fs").writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(process.argv.slice(1))); process.stdout.write(${JSON.stringify(`Input:${source}\nLine:12\nColumn:3\n`)}); process.exit(0);`,
    );
    const unsafe = t.mock.method(cp, "execSync", () => {
      throw new Error("Shell transport is prohibited in this control");
    });
    let result;
    try {
      result = await main.syncToSource(pdf, 2, 1.5, 3.25);
    } finally {
      restore();
    }
    assert.deepEqual(result, { file: source, line: 12, column: 3 });
    assert.equal(unsafe.mock.callCount(), 0);
    const args = fs.existsSync(receipt) ? JSON.parse(fs.readFileSync(receipt, "utf8")) : [];
    assert.equal(path.basename(args[0] || ""), "edit");
    assert.deepEqual(args.slice(1), ["-o", `2:1.5:3.25:${pdf}`]);
  });

  it("resolves a relative backward SyncTeX input beside its PDF", async (t) => {
    const pdf = path.join(directory, "document.pdf");
    fs.writeFileSync(pdf.replace(/\.pdf$/, ".synctex.gz"), "owned synchronization marker");
    const run = t.mock.method(cp, "execFile", (_command, _args, _options, callback) =>
      callback(null, "Input:chapters/chapter.tex\nLine:12\nColumn:3\n"),
    );

    assert.deepEqual(await main.syncToSource(pdf, 2, 1.5, 3.25), {
      file: path.join(directory, "chapters", "chapter.tex"),
      line: 12,
      column: 3,
    });
    assert.partialDeepStrictEqual(run.mock.calls.at(-1).arguments[2], {
      timeout: 5000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
  });

  for (const reason of ["caller cancellation", "package deactivation"]) {
    it(`closes the live helper after ${reason} without reporting a failure`, async (t) => {
      const pdf = path.join(directory, "document.pdf");
      const receipt = path.join(directory, "started");
      fs.writeFileSync(pdf.replace(/\.pdf$/, ".synctex.gz"), "owned synchronization marker");
      const restore = configureSyncTex(
        `require("node:module").runMain = () => {}; require("node:fs").writeFileSync(${JSON.stringify(receipt)}, "running"); setInterval(() => {}, 1000);`,
      );
      const binary = lumine.config.get("latex-tools.synctexPath");
      const execute = cp.execFile;
      const closed = Promise.withResolvers();
      let child;
      t.mock.method(cp, "execFile", (command, ...args) => {
        const spawned = execute(command, ...args);
        if (command === binary) {
          child = spawned;
          child.once("close", closed.resolve);
        }
        return spawned;
      });
      lumine.config.set("latex-tools.debug", true);
      const errors = t.mock.method(console, "error", () => {});
      const controller = new AbortController();
      const service = main.provideSynctex();
      const running = service.syncToSource(pdf, 1, 0, 0, { signal: controller.signal });
      try {
        await conditionPromise(() => fs.existsSync(receipt), "the owned SyncTeX helper");
        if (reason === "caller cancellation") controller.abort();
        else await lumine.packages.deactivatePackage("latex-tools");
        assert.equal(await running, null);
        await closed.promise;
        assert.equal(child.killed, true);
        assert.equal(
          errors.mock.calls
            .map((call) => call.arguments)
            .some(
              ([message, error]) =>
                message === "[LaTeX Tools] SyncTeX backward sync failed:" && error != null,
            ),
          false,
        );
        if (reason === "package deactivation")
          assert.equal(await service.syncToSource(pdf, 1, 0, 0), null);
      } finally {
        controller.abort();
        await running;
        if (child) await closed.promise;
        restore();
      }
    });
  }
});
