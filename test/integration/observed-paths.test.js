const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");

describe("LaTeX automatic compilation source paths", () => {
  let main, service, directory, source, chapter, figure, image, bibliography;
  let children, leases, previousPaths;
  beforeEach(async (t) => {
    previousPaths = lumine.project.getPaths();
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "latex-observed-inputs-")),
    );
    source = path.join(directory, "document.tex");
    chapter = path.join(directory, "chapter.tex");
    figure = path.join(directory, "generated.pdf");
    image = path.join(directory, "image.png");
    bibliography = path.join(directory, "references.bib");
    fs.writeFileSync(source, "\\documentclass{article}\n\\input{chapter}\n");
    fs.writeFileSync(chapter, "Initial chapter\n");
    for (const filePath of [figure, image, bibliography])
      fs.writeFileSync(filePath, "initial input");
    fs.writeFileSync(
      source.replace(/\.tex$/, ".fls"),
      `INPUT ${source}\nINPUT ${chapter}\nINPUT ${figure}\nOUTPUT ${figure}\nINPUT ${image}\nINPUT ${bibliography}\n`,
    );
    lumine.project.setPaths([directory]);
    await lumine.packages.activatePackage("tasks");
    main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
    service = main.buildService;
    leases = [];
    children = [];
    const nativeSpawn = childProcess.spawn;
    t.mock.method(childProcess, "spawn", (command, ...args) => {
      if (command !== "latexmk") return nativeSpawn.call(childProcess, command, ...args);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = t.mock.fn((signal) => child.emit("close", null, signal));
      children.push(child);
      return child;
    });
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    await lumine.packages.deactivatePackage("latex-tools");
    lumine.project.setPaths(previousPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    const owned = fs.realpathSync.native(directory);
    if (
      path.dirname(owned) !== fs.realpathSync.native(os.tmpdir()) ||
      !path.basename(owned).startsWith("latex-observed-inputs-")
    )
      throw new Error("Unsafe observed input fixture cleanup");
    fs.rmSync(owned, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("supplies compiler inputs for diagnostics without expanding automatic observation", () => {
    const provider = service.providers.get("latex-tools").provider;
    assert.equal(provider.getObservedPaths, undefined);
    assert.equal(provider.getWatchPaths, undefined);
    assert.deepEqual(provider.getDiagnosticPaths(source), [
      source,
      chapter,
      figure,
      image,
      bibliography,
    ]);
  });

  it("builds same-text root saves and ignores dependency and compiler output changes", async (t) => {
    const watched = [];
    const nativeWatch = lumine.fileWatchClient.watchFile.bind(lumine.fileWatchClient);
    t.mock.method(lumine.fileWatchClient, "watchFile", (filePath, ...args) => {
      const file = nativeWatch(filePath, ...args);
      watched.push({ filePath, file });
      return file;
    });
    const provider = main.providePdfBuildProvider();
    assert.equal(provider.toggleCompileOnSave(source), true);
    assert.deepEqual(
      watched.map(({ filePath }) => filePath),
      [source],
    );
    await Promise.all(watched.map(({ file }) => file.ready));

    const outputs = ["aux", "log", "bcf", "pdf", "synctex.gz"].map((extension) =>
      source.replace(/\.tex$/, `.${extension}`),
    );
    for (const output of outputs) fs.writeFileSync(output, "initial output\n");
    const changedFiles = [chapter, figure, image, bibliography, ...outputs].map((filePath) => {
      const file = nativeWatch(filePath);
      const observed = { filePath, file, changes: 0 };
      leases.push(
        file,
        file.onDidChange(() => observed.changes++),
      );
      return observed;
    });
    await Promise.all(changedFiles.map(({ file }) => file.ready));
    const changeDependenciesAndOutputs = async (revision) => {
      const before = changedFiles.map(({ changes }) => changes);
      for (const { filePath } of changedFiles) fs.appendFileSync(filePath, revision);
      await conditionPromise(
        () => changedFiles.every(({ changes }, index) => changes > before[index]),
        "the dependency and compiler output changes to arrive",
      );
      await timeoutPromise(250);
    };
    await changeDependenciesAndOutputs("updated before compilation\n");
    assert.ok(children.length === 0);
    assert.deepEqual(service.getJobs({ providerId: "latex-tools" }), []);

    const original = fs.readFileSync(source);
    fs.writeFileSync(source, original);
    await conditionPromise(() => children.length === 1, "the same-text root save to compile");
    const first = service.getJob({ providerId: "latex-tools", filePath: source });
    assert.equal(first.reason, "save");
    await changeDependenciesAndOutputs("updated during compilation\n");
    children[0].emit("close", 0, null);
    await first.completion;
    await timeoutPromise(250);
    assert.equal(children.length, 1);
    assert.deepEqual(service.getJobs({ providerId: "latex-tools" }), [first]);
    assert.equal(first.state, "passed");
    assert.ok(main.getDiagnosticPaths(source).includes(figure));

    await changeDependenciesAndOutputs("updated after compilation\n");
    assert.equal(children.length, 1);
    assert.deepEqual(service.getJobs({ providerId: "latex-tools" }), [first]);

    fs.writeFileSync(source, original);
    await conditionPromise(() => children.length === 2, "the next same-text root save to compile");
    const second = service.getJob({ providerId: "latex-tools", filePath: source });
    assert.notEqual(second, first);
    assert.equal(second.reason, "save");
    children[1].emit("close", 0, null);
    await second.completion;
    assert.equal(second.state, "passed");
    assert.deepEqual(service.getJobs({ providerId: "latex-tools" }), [first, second]);
  });

  it("queues one follow-up for a split same-text source save across completion", async (t) => {
    let sourceWatch;
    const nativeWatch = lumine.fileWatchClient.watchFile.bind(lumine.fileWatchClient);
    t.mock.method(lumine.fileWatchClient, "watchFile", (filePath, ...args) => {
      const file = nativeWatch(filePath, ...args);
      if (filePath === source && !sourceWatch) sourceWatch = file;
      return file;
    });
    assert.equal(main.setCompileOnSaveForFile(source, true), true);
    const entry = [...service.observed.values()].find((item) => item.filePath === source);
    await entry.observation.ready;
    await entry.observation.hasChanges();
    const original = fs.readFileSync(source);
    const first = main.runCompilation(source);
    await conditionPromise(() => children.length === 1, "the manual compilation to start");

    let deadline;
    let intermediateSeen = false;
    const intermediate = new Promise((resolve, reject) => {
      deadline = setTimeout(
        () => reject(new Error("The native watcher did not observe the truncated source")),
        1000,
      );
      leases.push(
        sourceWatch.onDidChange(() => {
          if (intermediateSeen || fs.statSync(source).size !== 0) return;
          intermediateSeen = true;
          clearTimeout(deadline);
          children[0].emit("close", 0, null);
          resolve();
        }),
      );
    });
    try {
      fs.truncateSync(source, 0);
      await intermediate;
      // Restore within the observation's quiet interval, after a real native
      // event has delivered the intermediate file and the compiler has exited.
      await timeoutPromise(40);
    } finally {
      clearTimeout(deadline);
      fs.writeFileSync(source, original);
    }
    await first.completion;
    await entry.observation.hasChanges();
    assert.equal(intermediateSeen, true);
    assert.deepEqual(fs.readFileSync(source), original);
    assert.equal(first.state, "passed");
    await conditionPromise(() => children.length === 2, "the settled same-text save to compile");
    const second = service.getJob({ providerId: "latex-tools", filePath: source });
    assert.equal(second.reason, "save");
    children[1].emit("close", 0, null);
    await second.completion;
    await timeoutPromise(350);
    assert.equal(second.state, "passed");
    assert.equal(children.length, 2);
    assert.deepEqual(service.getJobs({ providerId: "latex-tools" }), [first, second]);

    fs.appendFileSync(source, "% A meaningful root edit after the split write\n");
    await conditionPromise(() => children.length === 3, "the changed root to compile");
    const third = service.getJob({ providerId: "latex-tools", filePath: source });
    assert.equal(third.reason, "save");
    children[2].emit("close", 0, null);
    await third.completion;
    assert.equal(third.state, "passed");
    assert.deepEqual(service.getJobs({ providerId: "latex-tools" }), [first, second, third]);
  });
});
