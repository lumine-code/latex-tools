const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
describe("LaTeX Tools document command targets", () => {
  let main, directory, first, second;
  beforeEach(async (t) => {
    for (const method of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "latex-owned-command-")));
    for (const name of ["first", "second"]) {
      await fs.writeFile(path.join(directory, name + ".tex"), "Original " + name);
      await fs.writeFile(path.join(directory, name + ".pdf"), "Owned inert PDF bytes");
    }
    first = await lumine.workspace.open(path.join(directory, "first.tex"));
    const firstPane = lumine.workspace.paneForItem(first);
    firstPane.splitRight();
    second = await lumine.workspace.open(path.join(directory, "second.tex"));
    firstPane.activate();
    await lumine.packages.activatePackage("tasks");
    main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
    main.consumeOpenExternal({ openExternal: async () => {} });
    t.mock.method(main, "runCompilation", () => {});
    t.mock.method(main, "cleanFile", async () => {});
    t.mock.method(main.buildService, "stop", () => true);
    t.mock.method(main, "_openPdfDirect", async () => {});
    t.mock.method(main, "_openPdfExternalDirect", async () => {});
    t.mock.method(main, "syncToPdf", async () => null);
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("latex-tools");
    first?.destroy();
    second?.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    if (
      path.dirname(await fs.realpath(directory)) !== (await fs.realpath(os.tmpdir())) ||
      !path.basename(directory).startsWith("latex-owned-command-")
    )
      throw Error("Unsafe fixture cleanup");
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  for (const command of [
    "compile",
    "open-pdf",
    "open-pdf-external",
    "clean",
    "interrupt",
    "kill-and-clean",
    "toggle-compile-on-save",
    "synctex",
  ]) {
    it(`applies ${command} to its inactive split editor`, async (t) => {
      const target = second.getPath();
      assert.equal(lumine.workspace.getActiveTextEditor(), first);
      if (command === "compile") {
        first.setText("Changed first");
        second.setText("Changed second");
      }
      if (command === "interrupt" || command === "kill-and-clean") {
        t.mock.method(main, "checkBuildStatus", () => true);
      }
      await lumine.commands.dispatch(second.getElement(), "latex-tools:" + command);
      if (command === "compile") {
        assert.deepEqual(
          main.runCompilation.mock.calls.map((call) => call.arguments),
          [[target]],
        );
        assert.equal(await fs.readFile(target, "utf8"), "Changed second");
        assert.equal(await fs.readFile(first.getPath(), "utf8"), "Original first");
      } else if (command === "open-pdf")
        assert.deepEqual(
          main._openPdfDirect.mock.calls.map((call) => call.arguments),
          [[target.replace(/\.tex$/, ".pdf"), {}, target]],
        );
      else if (command === "open-pdf-external")
        assert.deepEqual(
          main._openPdfExternalDirect.mock.calls.map((call) => call.arguments),
          [[target.replace(/\.tex$/, ".pdf")]],
        );
      else if (command === "clean" || command === "kill-and-clean")
        assert.deepEqual(
          main.cleanFile.mock.calls.map((call) => call.arguments),
          [[target]],
        );
      else if (command === "interrupt")
        assert.deepEqual(
          main.buildService.stop.mock.calls.map((call) => call.arguments),
          [
            [
              {
                providerId: "latex-tools",
                filePath: target,
              },
            ],
          ],
        );
      else if (command === "toggle-compile-on-save") {
        assert.equal(main.isCompileOnSaveEnabledForFile(target), true);
        assert.equal(main.isCompileOnSaveEnabledForFile(first.getPath()), false);
      } else {
        assert.equal(main.syncToPdf.mock.callCount(), 1);
        const [file, line, column, { signal }] = main.syncToPdf.mock.calls.at(-1).arguments;
        assert.deepEqual([file, line, column], [target, 1, 1]);
        assert.equal(typeof signal.addEventListener, "function");
      }
    });
  }
  it("keeps workspace compilation using the active editor", async () => {
    await lumine.commands.dispatch(lumine.views.getView(lumine.workspace), "latex-tools:compile");
    assert.deepEqual(
      main.runCompilation.mock.calls.map((call) => call.arguments),
      [[first.getPath()]],
    );
  });
});
