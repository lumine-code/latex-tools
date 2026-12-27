const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
describe("LaTeX Tools independent external provider edges", () => {
  let main, directory, document, leases;
  beforeEach(async (t) => {
    for (const method of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    await lumine.packages.activatePackage("tasks");
    main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "latex-owned-edge-")));
    document = path.join(directory, "owned.tex");
    await fs.writeFile(path.join(directory, "owned.pdf"), "Owned inert PDF bytes");
    leases = [];
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    await lumine.packages.deactivatePackage("latex-tools");
    await lumine.fileWatchClient.settlePendingTeardown();
    if (
      path.dirname(await fs.realpath(directory)) !== (await fs.realpath(os.tmpdir())) ||
      !path.basename(directory).startsWith("latex-owned-edge-")
    )
      throw Error("Unsafe fixture cleanup");
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  it("keeps the previous PDF opener after an availability refresh fails", (t) => {
    const previous = { openExternal: t.mock.fn() };
    leases.push(main.consumeOpenExternal(previous));
    const failure = new Error("Cannot refresh commands");
    const refresh = t.mock.method(lumine.commands, "invalidateAvailability", () => {
      throw failure;
    });
    try {
      assert.throws(
        () => main.consumeOpenExternal({}),
        (error) => error === failure,
      );
    } finally {
      refresh.mock.restore();
    }
    assert.equal(main.openExternalService, previous);
  });
  for (const withdrawal of ["older", "newer", "none"]) {
    it(`uses the remaining external provider after ${withdrawal} edge withdraws`, async (t) => {
      const offer = () => {
        const api = { openExternal: t.mock.fn(async () => {}) };
        const lease = lumine.packages.serviceHub.provide("open-external", "1.0.0", api);
        leases.push(lease);
        return { api, lease };
      };
      const older = offer(),
        newer = offer();
      if (withdrawal !== "none") (withdrawal === "older" ? older : newer).lease.dispose();
      assert.equal(await main.openPdfExternalForFile(document), true);
      const expected = withdrawal === "newer" ? older : newer;
      assert.deepEqual(globalThis.callArgs(expected.api.openExternal), [
        [path.join(directory, "owned.pdf")],
      ]);
    });
  }
});
