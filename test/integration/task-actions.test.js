const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const promises = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { Disposable } = require("lumine");

describe("LaTeX execution actions", () => {
  let main, service, taskProvider, directory, source, pdf, previousPaths, leases;
  beforeEach(async () => {
    previousPaths = lumine.project.getPaths();
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "latex-task-actions-")));
    source = path.join(directory, "document.tex");
    pdf = path.join(directory, "document.pdf");
    fs.writeFileSync(source, "\\documentclass{article}\n");
    lumine.project.setPaths([directory]);
    await lumine.packages.activatePackage("tasks");
    main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
    service = main.buildService;
    taskProvider = service.providers.get("latex-tools").provider;
    leases = [];
  });
  afterEach(async () => {
    for (const lease of leases.reverse()) lease.dispose();
    await lumine.packages.deactivatePackage("latex-tools");
    lumine.project.setPaths(previousPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    const owned = fs.realpathSync(directory);
    if (
      path.dirname(owned) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(owned).startsWith("latex-task-actions-")
    )
      throw new Error("Unsafe task action fixture cleanup");
    fs.rmSync(owned, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function execution(overrides = {}) {
    return {
      job: { state: "collecting" },
      filePath: source,
      code: 0,
      signal: null,
      error: null,
      plan: {
        cwd: directory,
        artifacts: [{ path: pdf, kind: "pdf", sourcePath: source }],
        diagnosticSnapshot: require("../../lib/latex-target").snapshotDiagnostics(source),
      },
      ...overrides,
    };
  }
  async function collected(overrides, provider = taskProvider) {
    const result = execution(overrides);
    const output = await provider.collectResult(result, new AbortController().signal);
    result.job.state = "passed";
    return { result, output, action: output.actions[0] };
  }
  function anotherService() {
    const alternate = new service.constructor();
    leases.push(new Disposable(() => alternate.dispose()));
    const edge = main.consumeTasks(alternate);
    leases.push(edge);
    return { alternate, edge };
  }
  async function holdPdfStat(t) {
    const nativeStat = promises.stat;
    const stat = await nativeStat(pdf);
    let release, entered;
    const started = new Promise((resolve) => (entered = resolve));
    const pending = new Promise((resolve) => (release = () => resolve(stat)));
    t.mock.method(promises, "stat", (filePath, ...args) => {
      if (filePath !== pdf) return nativeStat(filePath, ...args);
      entered();
      return pending;
    });
    leases.push(new Disposable(release));
    return { started, release };
  }

  it("offers an unchanged existing declared PDF and opens its captured custom path and source", async (t) => {
    const outputDirectory = path.join(directory, "output");
    fs.mkdirSync(outputDirectory);
    const outputPath = path.join(outputDirectory, "published.pdf");
    fs.writeFileSync(outputPath, "%PDF-1.7\nOwned compiled output\n");
    const before = fs.statSync(outputPath).mtimeMs;
    const { result, action } = await collected({
      plan: { cwd: directory, artifacts: [{ path: "output/published.pdf", kind: "pdf" }] },
    });
    assert.equal(action.id, "open-pdf");
    assert.equal(action.label, "Open PDF");
    assert.equal(fs.statSync(outputPath).mtimeMs, before);
    const association = t.mock.method(service, "associateArtifact");
    const open = t.mock.method(lumine.workspace, "open", () => {
      assert.deepEqual(
        association.mock.calls.map((call) => call.arguments),
        [[{ providerId: "latex-tools", filePath: source }, outputPath]],
      );
      return Promise.resolve({});
    });
    t.mock.method(main, "getRootFilePath", () => {
      throw new Error("The action must not rediscover a root");
    });
    t.mock.method(main, "commandDocument", () => {
      throw new Error("The action must not borrow document focus");
    });
    const controller = new AbortController();

    assert.equal(await action.run(result.job, controller.signal), true);

    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [
        [
          outputPath,
          {
            searchAllPanes: true,
            signal: controller.signal,
          },
        ],
      ],
    );
  });

  for (const kind of ["missing", "empty", "directory"]) {
    it(`does not offer a ${kind} PDF output`, async () => {
      if (kind === "empty") fs.writeFileSync(pdf, "");
      if (kind === "directory") fs.mkdirSync(pdf);
      assert.deepEqual((await collected()).output.actions, []);
    });
  }

  it("does not infer a PDF when the execution declares another artifact kind", async () => {
    fs.writeFileSync(pdf, "previous output");
    const { output } = await collected({
      plan: { cwd: directory, artifacts: [{ path: "document.png", kind: "png" }] },
    });
    assert.deepEqual(output.actions, []);
  });

  for (const [reason, overrides] of [
    ["compiler failure", { code: 12 }],
    ["launcher failure", { error: new Error("Cannot launch latexmk") }],
    ["termination", { signal: "SIGTERM" }],
    ["semantic failure", { failed: true }],
    ["failed result state", { job: { state: "collecting", resultFailed: true } }],
  ]) {
    it(`does not offer an old PDF after ${reason}`, async () => {
      fs.writeFileSync(pdf, "previous compiled output");
      assert.deepEqual((await collected(overrides)).output.actions, []);
    });
  }

  it("declines another execution or a result that is not successful", async (t) => {
    fs.writeFileSync(pdf, "compiled output");
    const { result, action } = await collected();
    const open = t.mock.method(lumine.workspace, "open", () => {});
    assert.equal(await action.run({ state: "passed" }, new AbortController().signal), false);
    result.job.state = "failed";
    assert.equal(await action.run(result.job, new AbortController().signal), false);
    assert.equal(open.mock.callCount(), 0);
  });

  it("reports a removed or emptied output to Tasks without its own duplicate notification", async (t) => {
    fs.writeFileSync(pdf, "compiled output");
    const { result, action } = await collected();
    const open = t.mock.method(lumine.workspace, "open", () => {});
    const notify = t.mock.method(lumine.notifications, "addError", () => {});
    fs.unlinkSync(pdf);
    await assert.rejects(
      action.run(result.job, new AbortController().signal),
      (error) => error instanceof Error && /Unable to read compiled PDF/.test(error.message),
    );
    fs.writeFileSync(pdf, "");
    await assert.rejects(
      action.run(result.job, new AbortController().signal),
      (error) =>
        error instanceof Error && /Compiled PDF is unavailable or empty/.test(error.message),
    );
    assert.equal(open.mock.callCount(), 0);
    assert.equal(notify.mock.callCount(), 0);
  });

  it("propagates an opener failure with the output path and no duplicate notification", async (t) => {
    fs.writeFileSync(pdf, "compiled output");
    const { result, action } = await collected();
    t.mock.method(
      lumine.workspace,
      "open",
      (
        (error) => () =>
          Promise.reject(error)
      )(new Error("Owned opener failure")),
    );
    const notify = t.mock.method(lumine.notifications, "addError", () => {});
    await assert.rejects(
      action.run(result.job, new AbortController().signal),
      (error) =>
        error instanceof Error &&
        /Unable to open compiled PDF.*Owned opener failure/.test(error.message),
    );
    assert.equal(notify.mock.callCount(), 0);
  });

  it("honors cancellation while collecting the PDF action", async (t) => {
    fs.writeFileSync(pdf, "compiled output");
    const held = await holdPdfStat(t);
    const controller = new AbortController();
    const collecting = taskProvider.collectResult(execution(), controller.signal);
    await held.started;
    controller.abort();
    held.release();
    await assert.rejects(collecting);
  });

  it("honors the action lifetime while its file is being checked", async (t) => {
    fs.writeFileSync(pdf, "compiled output");
    const { result, action } = await collected();
    const held = await holdPdfStat(t);
    const controller = new AbortController();
    const open = t.mock.method(lumine.workspace, "open", () => {});
    const running = action.run(result.job, controller.signal);
    await held.started;
    controller.abort();
    held.release();
    await assert.rejects(running);
    assert.equal(await action.run(result.job, controller.signal), false);
    assert.equal(open.mock.callCount(), 0);
  });

  for (const withdrawal of ["provider", "backend"]) {
    it(`keeps a pending action inert after its ${withdrawal} retires`, async (t) => {
      fs.writeFileSync(pdf, "compiled output");
      const { result, action } = await collected();
      const held = await holdPdfStat(t);
      const open = t.mock.method(lumine.workspace, "open", () => {});
      const running = action.run(result.job, new AbortController().signal);
      await held.started;
      if (withdrawal === "provider") {
        await lumine.packages.deactivatePackage("latex-tools");
        main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
      } else {
        await lumine.packages.deactivatePackage("tasks");
      }
      held.release();
      assert.equal(await running, false);
      assert.equal(open.mock.callCount(), 0);
    });
  }

  it("checks cancellation again after associating the artifact and before opening it", async (t) => {
    fs.writeFileSync(pdf, "compiled output");
    const { result, action } = await collected();
    const controller = new AbortController();
    t.mock.method(service, "associateArtifact", () => controller.abort());
    const open = t.mock.method(lumine.workspace, "open", () => {});
    await assert.rejects(action.run(result.job, controller.signal));
    assert.equal(open.mock.callCount(), 0);
  });

  it("retains the originating task service when another backend becomes preferred during collection", async (t) => {
    fs.writeFileSync(pdf, "compiled output");
    const held = await holdPdfStat(t);
    const result = execution();
    const collecting = taskProvider.collectResult(result, new AbortController().signal);
    await held.started;
    const { alternate } = anotherService();
    assert.equal(main.buildService, alternate);
    held.release();
    const { actions } = await collecting;
    result.job.state = "passed";
    const originalAssociation = t.mock.method(service, "associateArtifact");
    const otherAssociation = t.mock.method(alternate, "associateArtifact");
    const open = t.mock.method(
      lumine.workspace,
      "open",
      (
        (value) => () =>
          Promise.resolve(value)
      )({}),
    );

    assert.equal(await actions[0].run(result.job, new AbortController().signal), true);

    assert.deepEqual(
      originalAssociation.mock.calls.map((call) => call.arguments),
      [[{ providerId: "latex-tools", filePath: source }, pdf]],
    );
    assert.equal(otherAssociation.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 1);
  });

  it("keeps an action available until the last edge for its originating service leaves", async (t) => {
    fs.writeFileSync(pdf, "compiled output");
    const { alternate, edge } = anotherService();
    const second = main.consumeTasks(alternate);
    leases.push(second);
    const alternateProvider = alternate.providers.get("latex-tools").provider;
    const { result, action } = await collected(undefined, alternateProvider);
    const open = t.mock.method(
      lumine.workspace,
      "open",
      (
        (value) => () =>
          Promise.resolve(value)
      )({}),
    );
    edge.dispose();

    assert.equal(await action.run(result.job, new AbortController().signal), true);

    second.dispose();
    assert.equal(main.buildService, service);
    assert.equal(await action.run(result.job, new AbortController().signal), false);
    assert.equal(open.mock.callCount(), 1);
  });
});
