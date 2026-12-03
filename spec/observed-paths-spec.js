const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");

describe("LaTeX automatic compilation source paths", () => {
  let main, service, directory, source, chapter, figure, image, bibliography;
  let children, leases, previousPaths;
  beforeEach(async () => {
    jasmine.useRealClock();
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
    spyOn(childProcess, "spawn").and.callFake((command, ...args) => {
      if (command !== "latexmk") return nativeSpawn.call(childProcess, command, ...args);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = jasmine
        .createSpy("stop compiler")
        .and.callFake((signal) => child.emit("close", null, signal));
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
    expect(provider.getObservedPaths).toBeUndefined();
    expect(provider.getWatchPaths).toBeUndefined();
    expect(provider.getDiagnosticPaths(source)).toEqual([
      source,
      chapter,
      figure,
      image,
      bibliography,
    ]);
  });

  it("builds same-text root saves and ignores dependency and compiler output changes", async () => {
    const watched = [];
    const nativeWatch = lumine.fileWatchClient.watchFile.bind(lumine.fileWatchClient);
    spyOn(lumine.fileWatchClient, "watchFile").and.callFake((filePath, ...args) => {
      const file = nativeWatch(filePath, ...args);
      watched.push({ filePath, file });
      return file;
    });
    const provider = main.providePdfBuildProvider();
    expect(provider.toggleCompileOnSave(source)).toBeTrue();
    expect(watched.map(({ filePath }) => filePath)).toEqual([source]);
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
    expect(children.length).toBe(0);
    expect(service.getJobs({ providerId: "latex-tools" })).toEqual([]);

    const original = fs.readFileSync(source);
    fs.writeFileSync(source, original);
    await conditionPromise(() => children.length === 1, "the same-text root save to compile");
    const first = service.getJob({ providerId: "latex-tools", filePath: source });
    expect(first.reason).toBe("save");
    await changeDependenciesAndOutputs("updated during compilation\n");
    children[0].emit("close", 0, null);
    await first.completion;
    await timeoutPromise(250);
    expect(children.length).toBe(1);
    expect(service.getJobs({ providerId: "latex-tools" })).toEqual([first]);
    expect(first.state).toBe("passed");
    expect(main.getDiagnosticPaths(source)).toContain(figure);

    await changeDependenciesAndOutputs("updated after compilation\n");
    expect(children.length).toBe(1);
    expect(service.getJobs({ providerId: "latex-tools" })).toEqual([first]);

    fs.writeFileSync(source, original);
    await conditionPromise(() => children.length === 2, "the next same-text root save to compile");
    const second = service.getJob({ providerId: "latex-tools", filePath: source });
    expect(second).not.toBe(first);
    expect(second.reason).toBe("save");
    children[1].emit("close", 0, null);
    await second.completion;
    expect(second.state).toBe("passed");
    expect(service.getJobs({ providerId: "latex-tools" })).toEqual([first, second]);
  });

  it("queues one follow-up for a split same-text source save across completion", async () => {
    let sourceWatch;
    const nativeWatch = lumine.fileWatchClient.watchFile.bind(lumine.fileWatchClient);
    spyOn(lumine.fileWatchClient, "watchFile").and.callFake((filePath, ...args) => {
      const file = nativeWatch(filePath, ...args);
      if (filePath === source && !sourceWatch) sourceWatch = file;
      return file;
    });
    expect(main.setCompileOnSaveForFile(source, true)).toBeTrue();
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
    expect(intermediateSeen).toBeTrue();
    expect(fs.readFileSync(source)).toEqual(original);
    expect(first.state).toBe("passed");
    await conditionPromise(() => children.length === 2, "the settled same-text save to compile");
    const second = service.getJob({ providerId: "latex-tools", filePath: source });
    expect(second.reason).toBe("save");
    children[1].emit("close", 0, null);
    await second.completion;
    await timeoutPromise(350);
    expect(second.state).toBe("passed");
    expect(children.length).toBe(2);
    expect(service.getJobs({ providerId: "latex-tools" })).toEqual([first, second]);

    fs.appendFileSync(source, "% A meaningful root edit after the split write\n");
    await conditionPromise(() => children.length === 3, "the changed root to compile");
    const third = service.getJob({ providerId: "latex-tools", filePath: source });
    expect(third.reason).toBe("save");
    children[2].emit("close", 0, null);
    await third.completion;
    expect(third.state).toBe("passed");
    expect(service.getJobs({ providerId: "latex-tools" })).toEqual([first, second, third]);
  });
});
