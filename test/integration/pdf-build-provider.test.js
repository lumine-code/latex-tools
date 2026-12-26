const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const promises = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { Disposable, Emitter } = require("lumine");
const manifest = require("../../package.json");

describe("LaTeX PDF build provider", () => {
  let main, backend, provider, directory, source, pdf, leases;

  async function holdSourceInspection(t) {
    const nativeStat = promises.stat;
    const stats = await nativeStat.call(promises, source);
    let finish, entered;
    const pending = new Promise((resolve) => {
      finish = () => resolve(stats);
    });
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    t.mock.method(promises, "stat", (filePath, ...args) => {
      if (filePath !== source) return nativeStat.call(promises, filePath, ...args);
      entered();
      return pending;
    });
    leases.push(new Disposable(finish));
    return { started, finish };
  }

  beforeEach(async () => {
    // Match the provider's physical path spelling when Windows TEMP uses a short alias.
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "latex-pdf-provider-")),
    );
    source = path.join(directory, "document.tex");
    pdf = path.join(directory, "document.pdf");
    fs.writeFileSync(source, "\\documentclass{article}\n");
    fs.writeFileSync(pdf, "Owned inert PDF fixture");
    lumine.project.setPaths([directory]);
    await lumine.packages.activatePackage("tasks");
    main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
    backend = main.buildService;
    provider = main.providePdfBuildProvider();
    leases = [];
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    await lumine.packages.deactivatePackage("latex-tools");
    lumine.project.setPaths([]);
    await lumine.fileWatchClient.settlePendingTeardown();
    const owned = fs.realpathSync.native(directory);
    if (
      path.dirname(owned) !== fs.realpathSync.native(os.tmpdir()) ||
      !path.basename(owned).startsWith("latex-pdf-provider-")
    )
      throw new Error("Unsafe PDF provider fixture cleanup");
    fs.rmSync(owned, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("publishes its independent versioned PDF build provider", () => {
    assert.deepEqual(manifest.providedServices["pdf-view.build-provider"].versions, {
      "1.0.0": "providePdfBuildProvider",
    });
    const received = [];
    leases.push(
      lumine.packages.serviceHub.consume("pdf-view.build-provider", "^1.0.0", (value) => {
        if (value.id === "latex-tools") received.push(value);
        return new Disposable();
      }),
    );
    assert.equal(received.length, 1);
    assert.equal(received[0].name, "LaTeX");
    assert.deepEqual(Object.keys(received[0]).sort(), [
      "build",
      "canBuild",
      "canToggleCompileOnSave",
      "id",
      "isBuilding",
      "isCompileOnSaveEnabled",
      "name",
      "observeBuilding",
      "onDidChangeBuilds",
      "onDidChangeSources",
      "resolveSource",
      "toggleCompileOnSave",
    ]);
  });

  it("resolves an existing PDF with a closed source and no build history", async () => {
    assert.deepEqual(lumine.workspace.getTextEditors(), []);
    assert.deepEqual(backend.getJobs({ providerId: "latex-tools" }), []);
    assert.equal(await provider.resolveSource(pdf), source);
    assert.equal(provider.canBuild(source), true);
    assert.equal(backend.getArtifactTarget(pdf), null);
  });

  it("prefers its explicit source association and declines another provider's association", async () => {
    const renamed = path.join(directory, "published.pdf");
    backend.associateArtifact({ providerId: "latex-tools", filePath: source }, renamed);
    assert.equal(await provider.resolveSource(renamed), source);
    leases.push(
      backend.registerProvider({
        id: "other-pdf-provider",
        name: "Other",
        supports: () => true,
        prepare: () => ({ cmd: "unused", args: [], cwd: directory }),
      }),
    );
    backend.associateArtifact({ providerId: "other-pdf-provider", filePath: source }, pdf);
    assert.equal(await provider.resolveSource(pdf, { sourcePath: source }), null);
  });

  it("validates restored hints against the canonical root output", async () => {
    const chapter = path.join(directory, "chapter.tex");
    fs.writeFileSync(chapter, "% !TEX root = document.tex\nChapter\n");
    assert.equal(await provider.resolveSource(pdf, { sourcePath: chapter }), source);
    assert.equal(
      await provider.resolveSource(path.join(directory, "unrelated.pdf"), { sourcePath: chapter }),
      null,
    );
    assert.equal(await provider.resolveSource(path.join(directory, "chapter.pdf")), null);
  });

  it("does not claim missing sources, directories or non-PDF documents", async () => {
    assert.equal(await provider.resolveSource(path.join(directory, "missing.pdf")), null);
    fs.mkdirSync(path.join(directory, "folder.tex"));
    assert.equal(await provider.resolveSource(path.join(directory, "folder.pdf")), null);
    assert.equal(await provider.resolveSource(source), null);
  });

  it("keeps availability and concurrent output-writing queries free of source discovery", (t) => {
    const jobs = [
      { state: "running", artifacts: [{ path: pdf, kind: "pdf" }] },
      { state: "collecting", artifacts: [{ path: pdf, kind: "pdf" }] },
    ];
    const latest = t.mock.method(backend, "getJob", () => null);
    t.mock.method(backend, "getJobs", () => jobs);
    t.mock.method(
      backend,
      "getObserved",
      (
        (value) => () =>
          value
      )([{ providerId: "latex-tools", filePath: source }]),
    );
    const root = t.mock.method(main, "getRootFilePath", () => {
      throw new Error("Unexpected root discovery");
    });
    const stat = t.mock.method(promises, "stat", () => {
      throw new Error("Unexpected filesystem query");
    });
    assert.equal(provider.canBuild(source), true);
    assert.equal(provider.canBuild(pdf), false);
    assert.equal(provider.canToggleCompileOnSave(source), true);
    assert.equal(provider.isCompileOnSaveEnabled(source), true);
    assert.equal(provider.canToggleCompileOnSave(pdf), false);
    assert.equal(provider.canToggleCompileOnSave("relative.tex"), false);
    assert.equal(provider.isCompileOnSaveEnabled(pdf), false);
    assert.equal(provider.isBuilding(pdf), true);
    jobs.shift();
    assert.equal(provider.isBuilding(pdf), true);
    jobs.shift();
    assert.equal(provider.isBuilding(pdf), false);
    latest.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ state: "preparing" }),
    );
    assert.equal(provider.canBuild(source), false);
    assert.equal(provider.canToggleCompileOnSave(source), true);
    assert.equal(provider.isCompileOnSaveEnabled(source), true);
    assert.equal(root.mock.callCount(), 0);
    assert.equal(stat.mock.callCount(), 0);
  });

  it("toggles compile-on-save for a closed source without compiling or opening Tasks", async (t) => {
    const build = (await lumine.packages.activatePackage("tasks")).mainModule;
    const ensurePanel = t.mock.method(build, "ensurePanel");
    const run = t.mock.method(backend, "run", () => null);
    const success = t.mock.method(lumine.notifications, "addSuccess", () => {});
    const info = t.mock.method(lumine.notifications, "addInfo", () => {});
    const changes = t.mock.fn();
    leases.push(provider.onDidChangeBuilds(changes));
    assert.deepEqual(lumine.workspace.getTextEditors(), []);
    assert.equal(provider.canToggleCompileOnSave(source), true);
    assert.equal(provider.isCompileOnSaveEnabled(source), false);

    assert.equal(provider.toggleCompileOnSave(source), true);
    assert.equal(provider.isCompileOnSaveEnabled(source), true);
    assert.deepEqual(backend.getObserved({ providerId: "latex-tools" }), [
      { providerId: "latex-tools", filePath: source },
    ]);
    assert.equal(changes.mock.callCount(), 1);

    assert.equal(provider.toggleCompileOnSave(source), true);
    assert.equal(provider.isCompileOnSaveEnabled(source), false);
    assert.deepEqual(backend.getObserved({ providerId: "latex-tools" }), []);
    assert.equal(changes.mock.callCount(), 2);
    assert.equal(run.mock.callCount(), 0);
    assert.deepEqual(backend.getJobs({ providerId: "latex-tools" }), []);
    assert.equal(ensurePanel.mock.callCount(), 0);
    assert.equal(build.panel, null);
    assert.equal(success.mock.callCount(), 0);
    assert.equal(info.mock.callCount(), 0);
  });

  it("routes a build through its own shared backend and becomes unavailable when it leaves", async (t) => {
    const job = { id: "owned-job" };
    const run = t.mock.method(main, "runCompilation", () => job);
    assert.equal(provider.build(source), job);
    assert.deepEqual(
      run.mock.calls.map((call) => call.arguments),
      [[source]],
    );
    await lumine.packages.deactivatePackage("tasks");
    assert.equal(provider.canBuild(source), false);
    assert.equal(provider.build(source), null);
    assert.equal(provider.isBuilding(pdf), false);
    assert.equal(provider.canToggleCompileOnSave(source), false);
    assert.equal(provider.isCompileOnSaveEnabled(source), false);
    assert.equal(provider.toggleCompileOnSave(source), false);
    assert.equal(run.mock.callCount(), 1);
  });

  it("publishes cached activity, source changes and backend edge changes", (t) => {
    const changes = new Emitter();
    let observedChanged;
    const builds = t.mock.fn();
    const sources = t.mock.fn();
    leases.push(changes, provider.onDidChangeBuilds(builds), provider.onDidChangeSources(sources));
    const edge = main.consumeTasks({
      registerProvider: () => new Disposable(),
      onDidChangeJob: (callback) => changes.on("job", callback),
      onDidChangeObserved: (callback) => {
        observedChanged = callback;
        return new Disposable();
      },
      onDidChangeArtifactTargets: (callback) => changes.on("source", callback),
      getObserved: () => [],
      getJobs: () => [],
    });
    leases.push(edge);
    assert.deepEqual(
      sources.mock.calls.map((call) => call.arguments),
      [[{}]],
    );
    assert.equal(builds.mock.callCount(), 1);
    changes.emit("job", { providerId: "unrelated" });
    assert.equal(builds.mock.callCount(), 1);
    changes.emit("job", { providerId: "latex-tools" });
    assert.equal(builds.mock.callCount(), 2);
    changes.emit("source", { artifactPath: pdf });
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        sources.mock.calls,
        [{ pdfPath: pdf }],
      ),
    );
    observedChanged({ providerId: "unrelated" });
    assert.equal(builds.mock.callCount(), 2);
    observedChanged({ providerId: "latex-tools" });
    assert.equal(builds.mock.callCount(), 3);
    edge.dispose();
    assert.deepEqual(sources.mock.calls.at(-1).arguments, [{}]);
    assert.equal(builds.mock.callCount(), 4);
    observedChanged({ providerId: "latex-tools" });
    assert.equal(builds.mock.callCount(), 4);
  });

  it("reports active PDF writes through a physical directory alias", async (t) => {
    const output = path.join(directory, "output");
    const alias = path.join(directory, "alias");
    const writer = path.join(directory, "writer");
    fs.mkdirSync(output);
    fs.symlinkSync(output, alias, process.platform === "win32" ? "junction" : "dir");
    fs.symlinkSync(output, writer, process.platform === "win32" ? "junction" : "dir");
    leases.push(
      new Disposable(() => fs.unlinkSync(alias)),
      new Disposable(() => fs.unlinkSync(writer)),
    );
    const outputPdf = path.join(output, "document.pdf");
    const aliasPdf = path.join(alias, "document.pdf");
    const outputStem = path.join(output, "document");
    const active = { artifacts: [{ path: outputPdf, kind: "pdf" }] };
    const jobs = t.mock.method(
      backend,
      "getJobs",
      (
        (value) => () =>
          value
      )([active]),
    );
    const changed = t.mock.fn();
    leases.push(provider.onDidChangeBuilds(changed));
    const realpath = t.mock.method(promises, "realpath");

    assert.equal(await provider.resolveSource(aliasPdf), null);
    assert.equal(changed.mock.callCount(), 1);
    realpath.mock.resetCalls();
    assert.equal(provider.isBuilding(outputPdf), true);
    assert.equal(provider.isBuilding(aliasPdf), true);
    assert.equal(provider.isBuilding(path.join(alias, "other.pdf")), false);

    active.artifacts[0].path = path.join(writer, "document.pdf");
    active.exclusiveOutputPath = outputStem;
    assert.equal(provider.isBuilding(outputPdf), true);
    assert.equal(provider.isBuilding(aliasPdf), true);
    assert.equal(realpath.mock.callCount(), 0);
    jobs.mock.mockImplementation(
      (
        (value) => () =>
          value
      )([]),
    );
    assert.equal(provider.isBuilding(aliasPdf), false);
  });

  it("honors cancellation while resolving the source", async (t) => {
    const inspection = await holdSourceInspection(t);
    const controller = new AbortController();
    const resolving = provider.resolveSource(pdf, { signal: controller.signal });
    await inspection.started;
    controller.abort();
    inspection.finish();
    await assert.rejects(resolving);
  });

  it("discards a pending reply after the authoritative source changes", async (t) => {
    const inspection = await holdSourceInspection(t);
    const resolving = provider.resolveSource(pdf);
    await inspection.started;
    backend.associateArtifact({ providerId: "latex-tools", filePath: source }, pdf);
    inspection.finish();
    assert.equal(await resolving, null);
  });

  it("keeps retired payloads and pending source replies inert after reactivation", async (t) => {
    const inspection = await holdSourceInspection(t);
    const resolving = provider.resolveSource(pdf);
    await inspection.started;
    const stale = provider;
    await lumine.packages.deactivatePackage("latex-tools");
    main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
    inspection.finish();
    assert.equal(await resolving, null);
    assert.equal(await stale.resolveSource(pdf), null);
    assert.equal(stale.canBuild(source), false);
    assert.equal(stale.build(source), null);
    assert.equal(stale.isBuilding(pdf), false);
    assert.equal(stale.canToggleCompileOnSave(source), false);
    assert.equal(stale.isCompileOnSaveEnabled(source), false);
    assert.equal(stale.toggleCompileOnSave(source), false);
    assert.deepEqual(main.buildService.getObserved({ providerId: "latex-tools" }), []);
    const callback = t.mock.fn();
    leases.push(stale.onDidChangeSources(callback), stale.onDidChangeBuilds(callback));
    main.buildService.associateArtifact({ providerId: "latex-tools", filePath: source }, pdf);
    assert.equal(callback.mock.callCount(), 0);
  });
});
