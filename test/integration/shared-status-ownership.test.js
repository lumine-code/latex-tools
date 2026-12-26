const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const manifest = require("../../package.json");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { Disposable } = require("lumine");

describe("LaTeX shared build status ownership", () => {
  let main, directory, editor, lease;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "latex-shared-status-")));
  });
  afterEach(async () => {
    lease?.dispose();
    editor?.destroy();
    await lumine.packages.deactivatePackage("latex-tools");
    await lumine.fileWatchClient.settlePendingTeardown();
    const owned = fs.realpathSync(directory);
    if (
      path.dirname(owned) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(owned).startsWith("latex-shared-status-")
    )
      throw new Error("Unsafe fixture cleanup");
    fs.rmSync(owned, { recursive: true, force: true });
  });
  it("declares only domain and build services, without a status-bar consumer", () => {
    assert.equal(manifest.consumedServices["status-bar"], undefined);
    assert.equal(main.consumeStatusBar, undefined);
    assert.equal(main.observedFilesList, null);
  });
  it("does not subscribe when a status-bar service appears", async (t) => {
    await lumine.packages.deactivatePackage("tasks");
    const observeWindows = t.mock.fn(
      (
        (value) => () =>
          value
      )(new Disposable()),
    );
    lease = lumine.packages.serviceHub.provide("status-bar", "2.0.0", { observeWindows });
    assert.equal(observeWindows.mock.callCount(), 0);
  });
  it("adds no provider tiles or tile menus while a document is observed", async () => {
    await lumine.packages.activatePackage("tasks");
    const source = path.join(directory, "document.tex");
    fs.writeFileSync(source, "source");
    editor = await lumine.workspace.open(source);
    assert.equal(main.setCompileOnSaveForFile(source, true), true);
    assert.equal(document.querySelector(".latex-tools-status, .latex-tools-observed-status"), null);
    assert.equal(
      lumine.contextMenu.itemSets.some((set) =>
        /latex-tools-(?:observed-)?status/.test(set.selector),
      ),
      false,
    );
  });
});
