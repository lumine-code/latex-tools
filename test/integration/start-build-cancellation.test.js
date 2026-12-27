const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Disposable } = require("lumine");

describe("LaTeX root discovery", () => {
  let main, directory, filePath, extraEditors, previousPaths;
  beforeEach(async () => {
    const language = await lumine.packages.activatePackage("language-text");
    await language.resourceLoadPromise;
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "latex-discovery-")));
    previousPaths = lumine.project.getPaths();
    lumine.project.setPaths([directory]);
    filePath = path.join(directory, "source.tex");
    fs.writeFileSync(filePath, "source");
    extraEditors = [];
    await lumine.packages.activatePackage("tasks");
    main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
  });
  afterEach(async () => {
    for (const editor of extraEditors) editor.destroy();
    await lumine.packages.deactivatePackage("latex-tools");
    lumine.project.setPaths(previousPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    const owned = fs.realpathSync.native(directory);
    if (
      owned !== directory ||
      path.dirname(owned) !== fs.realpathSync.native(os.tmpdir()) ||
      !path.basename(owned).startsWith("latex-discovery-")
    )
      throw new Error("Unsafe fixture cleanup");
    fs.rmSync(owned, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  function createFixture(name, content) {
    const fixture = path.join(directory, name);
    fs.writeFileSync(fixture, content);
    return fixture;
  }
  async function suspend(fixture) {
    const editor = await lumine.workspace.open(fixture);
    extraEditors.push(editor);
    editor.setGrammar(lumine.grammars.nullGrammar);
  }

  function offer(file) {
    const backend = {
      file,
      registerProvider(provider) {
        this.provider = provider;
        return new Disposable();
      },
      onDidChangeJob: () => new Disposable(),
      onDidChangeArtifactTargets: () => new Disposable(),
      onDidChangeObserved(callback) {
        this.changed = () => callback({ providerId: "latex-tools" });
        return new Disposable();
      },
      getObserved() {
        return [{ filePath: this.file }];
      },
    };
    backend.lease = main.consumeTasks(backend);
    return backend;
  }

  it("displays the exact watched source across moves, project changes and provider swaps", (t) => {
    const list = main._ensureObservedFilesList();
    const sync = t.mock.method(main, "getRootFilePath");
    const asyncLookup = t.mock.method(main, "getRootFilePathAsync");
    const other = createFixture("other.tex", "root");
    fs.writeFileSync(filePath, "% !TEX root = other.tex\n");
    const first = offer(filePath);
    assert.equal(list.items[0].rootDisplayPath, "source.tex");
    const moved = path.join(directory, "moved.tex");
    fs.renameSync(filePath, moved);
    lumine.project.setPaths([]);
    assert.equal(list.items[0].rootDisplayPath, filePath);
    first.file = moved;
    first.changed();
    assert.equal(list.items[0].rootPath, moved);
    const replacement = offer(other);
    fs.unlinkSync(moved);
    first.changed();
    assert.equal(list.items[0].rootPath, other);
    replacement.lease.dispose();
    assert.equal(list.items[0].rootPath, moved);
    first.lease.dispose();
    assert.deepEqual(list.items, []);
    assert.equal(sync.mock.callCount(), 0);
    assert.equal(asyncLookup.mock.callCount(), 0);
  });

  it("aborts asynchronous Tasks lookups on caller cancellation and provider withdrawal", async (t) => {
    const backend = offer(filePath);
    const { provider } = backend;
    const directoryRead = fs.promises.readdir;
    const gate = Promise.withResolvers();
    const reads = t.mock.method(fs.promises, "readdir", (dir, ...args) =>
      dir === directory ? gate.promise : directoryRead(dir, ...args),
    );
    const controller = new AbortController();
    const first = provider.resolveAsync(filePath, controller.signal);
    const second = provider.resolveAsync(filePath);
    try {
      await conditionPromise(
        () => globalThis.callArgs(reads).filter(([dir]) => dir === directory).length === 2,
      );
      controller.abort();
      assert.equal(await first, null);
      backend.lease.dispose();
      assert.equal(await second, null);
    } finally {
      gate.resolve([]);
    }
    assert.equal(await provider.resolveAsync(filePath), null);
    assert.equal(main.commandRoots.has(filePath), false);
  });

  it("accepts metadata-only changes to the source during discovery", async (t) => {
    const stat = fs.promises.stat;
    let revision = 0n;
    t.mock.method(fs.promises, "stat", async (file, options) => {
      const info = await stat(file, options);
      if (file === filePath && options?.bigint) info.ctimeNs = ++revision;
      return info;
    });
    assert.equal(await main.getRootFilePathAsync(filePath), filePath);
  });

  it("uses the same priorities for synchronous providers and interactive requests after file changes", async () => {
    const root = createFixture("article.tex", "\\documentclass{article}\n\\input{source}");
    const withPdf = createFixture("report.tex", "\\include{source}");
    const pdf = createFixture("report.pdf", "");
    const recorded = createFixture("recorded.tex", "compiled");
    const recorder = createFixture("recorded.fls", "OUTPUT source.tex\r\nINPUT ./source.tex\r\n");
    const sync = createFixture("recorded.synctex.gz", "");
    const { provider } = main.buildService.providers.get("latex-tools");
    const expectRoot = async (target) => {
      assert.equal(provider.resolve(filePath), target);
      assert.equal(await provider.resolveAsync(filePath), target);
    };
    await expectRoot(recorded);
    const ownSync = createFixture("source.synctex.gz", "");
    await expectRoot(filePath);
    fs.writeFileSync(filePath, "% !TEX root = middle\n");
    const middle = createFixture("middle.tex", "% !TEX root = 'article.tex'\n");
    await expectRoot(root);
    fs.writeFileSync(middle, "% !TEX root = source.tex\n");
    await expectRoot(filePath);
    fs.unlinkSync(ownSync);
    fs.writeFileSync(filePath, "chapter");
    fs.unlinkSync(sync);
    fs.writeFileSync(recorder, "OUTPUT source.tex\nINPUT other.tex\n");
    await expectRoot(withPdf);
    fs.unlinkSync(pdf);
    await expectRoot(root);
    fs.writeFileSync(root, "\\documentclass{article}\n");
    await expectRoot(filePath);
  });

  it("reads a shared cyclic include once per request and finds its exit regardless of traversal order", async (t) => {
    fs.mkdirSync(path.join(directory, "shared"));
    const first = createFixture("first.tex", "\\documentclass{article}\\import{shared/}{a}");
    const second = createFixture("second.tex", "\\begin{document}\\subfile{shared/b}");
    const a = createFixture("shared/a.tex", "\\input{b}");
    const b = createFixture("shared/b.tex", "\\include{a}\\input{../source}");
    const candidates = main.findRootCandidatesForFile(filePath);
    assert.deepEqual([...candidates].sort(), [first, second]);
    const read = t.mock.method(fs.promises, "readFile");
    const sync = t.mock.method(fs, "readFileSync");
    const list = t.mock.method(fs, "readdirSync");
    assert.equal(await main.getRootFilePathAsync(filePath), candidates[0]);
    for (const input of [a, b, first, second, filePath]) {
      assert.equal(globalThis.callArgs(read).filter(([file]) => file === input).length, 1);
      assert.ok(!globalThis.callArgs(sync).some(([file]) => file === input));
    }
    assert.ok(!globalThis.callArgs(list).some(([dir]) => dir === directory));
    fs.writeFileSync(b, "\\include{a}");
    assert.equal(await main.getRootFilePathAsync(filePath), filePath);
  });

  for (const cause of [
    "another command",
    "source replacement",
    "candidate removal",
    "editor modification",
    "project change",
    "grammar configuration",
    "deactivation",
  ]) {
    it("discards a pending root lookup on " + cause, async (t) => {
      const candidate = createFixture("candidate.tex", "\\documentclass{article}\\input{source}");
      const other = createFixture("other.tex", "% !TEX root = other.tex\n");
      const event = (file) => ({
        context: { documentItem: { filePath: file.replace(/\.tex$/, ".pdf") } },
      });
      const build = t.mock.method(main, "runCompilation", () => {});
      const read = fs.promises.readFile;
      const contents = fs.readFileSync(candidate, "utf8");
      let editor;
      if (cause === "editor modification") {
        const { provider } = main.buildService.providers.get("latex-tools");
        t.mock.method(provider, "resolveAsync", async (file) => file);
        editor = await lumine.workspace.open(filePath);
        extraEditors.push(editor);
      }
      const gate = Promise.withResolvers();
      let signal;
      t.mock.method(fs.promises, "readFile", async (file, options) => {
        if (file !== candidate) return read(file, options);
        signal = options.signal;
        return gate.promise;
      });
      // Isolate this command from the independent lookup that
      // Tasks performs while publishing targets for the newly opened editor.
      t.mock.method(main, "getRootFilePath", (file) => file);
      main.commandRoots.clear();
      const loading = main.compile(event(filePath));
      try {
        await conditionPromise(() => Boolean(signal));
        if (cause === "another command") await main.compile(event(other));
        if (cause === "source replacement") fs.writeFileSync(filePath, "% !TEX root = other.tex\n");
        if (cause === "candidate removal") fs.unlinkSync(candidate);
        if (cause === "editor modification") editor.insertText("changed");
        if (cause === "project change") lumine.project.setPaths([]);
        if (cause === "grammar configuration")
          lumine.config.set("core.customFileTypes", {
            [lumine.grammars.nullGrammar.scopeName]: ["tex"],
          });
        if (cause === "deactivation") await lumine.packages.deactivatePackage("latex-tools");
        if (cause !== "source replacement" && cause !== "candidate removal")
          assert.equal(signal.aborted, true);
      } finally {
        gate.resolve(contents);
        await loading;
      }
      assert.equal(main.commandRoots.has(filePath), false);
      assert.deepEqual(globalThis.callArgs(build), cause === "another command" ? [[other]] : []);
    });
  }
  it("does not read a suspended sibling root or its recorder during root discovery", async (t) => {
    const candidate = createFixture("suspended.tex", "\\documentclass{article}\n\\input{source}");
    const recorder = createFixture("suspended.fls", `INPUT ${filePath}\n`);
    await suspend(candidate);
    const read = t.mock.method(fs, "readFileSync");
    const asyncRead = t.mock.method(fs.promises, "readFile");
    const { provider } = main.buildService.providers.get("latex-tools");
    assert.equal(await provider.resolveAsync(candidate), candidate);
    assert.deepEqual(main.findRootCandidatesForFile(filePath), []);
    assert.equal(await main.getRootFilePathAsync(filePath), filePath);
    const inputs = [read, asyncRead].flatMap((method) =>
      globalThis.callArgs(method).map(([input]) => String(input)),
    );
    assert.ok(!inputs.includes(candidate));
    assert.ok(!inputs.includes(recorder));
  });

  it("does not read a suspended included source while inspecting another candidate", async (t) => {
    const candidate = createFixture("root.tex", "\\documentclass{article}\n\\input{bridge}");
    const included = createFixture("bridge.tex", "\\input{source}");
    await suspend(included);
    const read = t.mock.method(fs, "readFileSync");
    assert.deepEqual(main.findRootCandidatesForFile(filePath), []);
    const inputs = globalThis.callArgs(read).map(([input]) => String(input));
    assert.ok(inputs.includes(candidate));
    assert.ok(!inputs.includes(included));
  });
});
