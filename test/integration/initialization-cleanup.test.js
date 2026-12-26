const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("LaTeX Tools initialization cleanup", () => {
  it("unloads an initial bootstrap before activation subscriptions exist", async () => {
    const pack = lumine.packages.loadPackage("latex-tools");
    pack.requireMainModule();
    pack.initializeForExternalUse("initial package bootstrap");
    const context = pack.lifecycleContext;
    assert.equal(pack.mainInitialized, true);
    assert.equal(pack.mainActivated, false);

    await lumine.packages.unloadPackage("latex-tools", { serialize: false });

    assert.equal(context.subscriptions.disposed, true);
    assert.equal(lumine.packages.isPackageLoaded("latex-tools"), false);
  });
});
