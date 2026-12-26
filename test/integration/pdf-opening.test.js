const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const { Emitter } = require("lumine");

describe("latex-tools PDF opening notifications", () => {
  let mainModule, service, notification, sourcePath, pdfPath, emitter, latest;
  const start = (filePath) => {
    const job = { providerId: "latex-tools", filePath, state: "running" };
    latest.set(filePath, job);
    return job;
  };
  const finish = (filePath, state = "passed", job = latest.get(filePath) || start(filePath)) => {
    job.state = state;
    emitter.emit("finish", job);
  };

  beforeEach(async (t) => {
    await lumine.packages.activatePackage("tasks");
    const pack = await lumine.packages.activatePackage("latex-tools");
    mainModule = pack.mainModule;
    service = mainModule.buildService;
    emitter = new Emitter();
    latest = new Map();
    t.mock.method(service, "onDidFinishJob", (callback) => emitter.on("finish", callback));
    t.mock.method(service, "getJob", ({ filePath }) => latest.get(filePath) ?? null);
    sourcePath = path.resolve("document.tex");
    pdfPath = path.resolve("document.pdf");
    notification = { dismiss: t.mock.fn() };
    t.mock.method(
      lumine.notifications,
      "addInfo",
      (
        (value) => () =>
          value
      )(notification),
    );
    t.mock.method(lumine.notifications, "addWarning", () => {});
    t.mock.method(lumine.notifications, "addError", () => {});
    t.mock.method(mainModule, "_openPdfDirect", () => {});
    t.mock.method(mainModule, "_openPdfExternalDirect", () => {});
  });

  afterEach(async () => {
    mainModule.clearPendingPdfOpens();
    emitter.dispose();
    await lumine.packages.deactivatePackage("latex-tools");
  });

  it("keeps one wait and opens once after the matching build succeeds", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    mainModule.waitForBuildAndOpen(sourcePath, pdfPath);
    mainModule.waitForBuildAndOpen(sourcePath, pdfPath);
    assert.equal(lumine.notifications.addInfo.mock.callCount(), 1);

    finish(path.resolve("other.tex"));
    t.mock.timers.tick(100);
    assert.equal(notification.dismiss.mock.callCount(), 0);
    assert.equal(mainModule._openPdfDirect.mock.callCount(), 0);

    finish(sourcePath);
    t.mock.timers.tick(100);
    assert.ok(notification.dismiss.mock.callCount() > 0);
    assert.deepEqual(
      mainModule._openPdfDirect.mock.calls.map((call) => call.arguments),
      [[pdfPath, {}, sourcePath]],
    );
    finish(sourcePath);
    t.mock.timers.tick(100);
    assert.equal(mainModule._openPdfDirect.mock.callCount(), 1);
    assert.ok(mainModule.pendingPdfOpens.size === 0);
  });

  it("uses the latest requested destination without adding another wait", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const externalPath = path.resolve("external.pdf");
    mainModule.waitForBuildAndOpen(sourcePath, pdfPath);
    mainModule.waitForBuildAndOpen(sourcePath, externalPath, true);
    finish(sourcePath);
    t.mock.timers.tick(100);

    assert.equal(lumine.notifications.addInfo.mock.callCount(), 1);
    assert.equal(mainModule._openPdfDirect.mock.callCount(), 0);
    assert.deepEqual(
      mainModule._openPdfExternalDirect.mock.calls.map((call) => call.arguments),
      [[externalPath]],
    );
  });

  it("waits for a newer build instead of opening the previous build's output", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    mainModule.waitForBuildAndOpen(sourcePath, pdfPath);
    finish(sourcePath);
    start(sourcePath);
    t.mock.timers.tick(100);

    assert.equal(mainModule._openPdfDirect.mock.callCount(), 0);
    assert.equal(mainModule._openPdfExternalDirect.mock.callCount(), 0);
    assert.equal(mainModule.pendingPdfOpens.size, 1);

    finish(sourcePath);
    t.mock.timers.tick(100);
    assert.deepEqual(
      mainModule._openPdfDirect.mock.calls.map((call) => call.arguments),
      [[pdfPath, {}, sourcePath]],
    );
    assert.ok(mainModule.pendingPdfOpens.size === 0);
  });

  it("does not open stale output when a newer build fails during the open delay", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    mainModule.waitForBuildAndOpen(sourcePath, pdfPath);
    finish(sourcePath);
    start(sourcePath);
    finish(sourcePath, "failed");
    t.mock.timers.tick(100);

    assert.equal(mainModule._openPdfDirect.mock.callCount(), 0);
    assert.equal(mainModule._openPdfExternalDirect.mock.callCount(), 0);
    assert.ok(mainModule.pendingPdfOpens.size === 0);
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
  });

  it("keeps waiting when a superseded build finishes and opens the latest declared artifact", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const first = start(sourcePath);
    mainModule.waitForBuildAndOpen(sourcePath, pdfPath);
    const current = start(sourcePath);
    const outputPath = path.resolve("published.pdf");
    current.artifacts = [{ kind: "pdf", path: outputPath }];

    finish(sourcePath, "cancelled", first);
    t.mock.timers.tick(100);
    assert.equal(notification.dismiss.mock.callCount(), 0);
    assert.equal(mainModule._openPdfDirect.mock.callCount(), 0);

    finish(sourcePath);
    t.mock.timers.tick(100);
    assert.deepEqual(
      mainModule._openPdfDirect.mock.calls.map((call) => call.arguments),
      [[outputPath, {}, sourcePath]],
    );
  });

  for (const reason of ["Compiler error", "Build interrupted by user"]) {
    it(`clears the wait without another warning after ${reason.toLowerCase()}`, (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });

      mainModule.waitForBuildAndOpen(sourcePath, pdfPath);
      finish(sourcePath, "failed");
      assert.ok(notification.dismiss.mock.callCount() > 0);
      assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
      assert.equal(lumine.notifications.addError.mock.callCount(), 0);
      assert.ok(mainModule.pendingPdfOpens.size === 0);

      finish(sourcePath);
      t.mock.timers.tick(100);
      assert.equal(mainModule._openPdfDirect.mock.callCount(), 0);
    });
  }

  it("dismisses pending waits when deactivated", async () => {
    mainModule.waitForBuildAndOpen(sourcePath, pdfPath);
    await lumine.packages.deactivatePackage("latex-tools");
    assert.ok(notification.dismiss.mock.callCount() > 0);
    assert.ok(mainModule.pendingPdfOpens.size === 0);
  });

  it("cancels a delayed open when deactivated after the build finishes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    mainModule.waitForBuildAndOpen(sourcePath, pdfPath);
    finish(sourcePath);
    await lumine.packages.deactivatePackage("latex-tools");
    t.mock.timers.tick(100);
    assert.equal(mainModule._openPdfDirect.mock.callCount(), 0);
    assert.ok(mainModule.pendingPdfOpens.size === 0);
  });

  it("opens internal and external PDFs silently and keeps open errors", async (t) => {
    mainModule._openPdfDirect.mock.restore();
    mainModule._openPdfExternalDirect.mock.restore();
    const open = t.mock.method(
      lumine.workspace,
      "open",
      (
        (value) => () =>
          Promise.resolve(value)
      )({}),
    );
    mainModule.openExternalService = {
      openExternal: t.mock.fn(async () => {}),
    };

    await mainModule._openPdfDirect(pdfPath);
    await mainModule._openPdfExternalDirect(pdfPath);
    assert.equal(lumine.notifications.addInfo.mock.callCount(), 0);

    open.mock.mockImplementation(
      (
        (error) => () =>
          Promise.reject(error)
      )(new Error("Cannot read PDF")),
    );
    await mainModule._openPdfDirect(pdfPath);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        lumine.notifications.addError.mock.calls,
        [
          "Failed to open PDF",
          {
            detail: "Cannot read PDF",
            dismissable: true,
          },
        ],
      ),
    );

    mainModule.openExternalService.openExternal.mock.mockImplementation(
      (
        (error) => () =>
          Promise.reject(error)
      )(new Error("Cannot launch viewer")),
    );
    await mainModule._openPdfExternalDirect(pdfPath);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        lumine.notifications.addError.mock.calls,
        [
          "Failed to open PDF externally",
          {
            detail: "Cannot launch viewer",
            dismissable: true,
          },
        ],
      ),
    );
  });

  it("associates an explicit source before opening its PDF without requiring a previous job", async (t) => {
    const outputPath = path.resolve("published.pdf");
    const associate = t.mock.method(service, "associateArtifact", () => true);
    assert.equal(service.getJob({ providerId: "latex-tools", filePath: sourcePath }), null);
    mainModule._openPdfDirect.mock.restore();
    const open = t.mock.method(lumine.workspace, "open", () => {
      assert.deepEqual(
        associate.mock.calls.map((call) => call.arguments),
        [[{ providerId: "latex-tools", filePath: sourcePath }, outputPath]],
      );
      return Promise.resolve({});
    });

    await mainModule._openPdfDirect(outputPath, { split: "right" }, sourcePath);

    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [[outputPath, { searchAllPanes: true, split: "right" }]],
    );
  });
});
