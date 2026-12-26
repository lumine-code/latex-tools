const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Icon } = require("lumine");

describe("latex-tools item actions", () => {
  let list, iconRegistration;

  const item = {
    filePath: "C:\\project\\document.tex",
    displayPath: "document.tex",
    rootDisplayPath: "",
  };

  function setItems(items) {
    list.items = items;
    return list.selectList.setItems(items);
  }

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    const pkg = await lumine.packages.activatePackage("latex-tools");
    assert.equal(pkg.mainModule.observedFilesList, null);
    await pkg.mainModule.showObservedFiles();
    list = pkg.mainModule.observedFilesList;
  });

  afterEach(async () => {
    iconRegistration?.dispose();
    await lumine.packages.deactivatePackage("latex-tools");
  });

  it("routes observed file paths through the shared icon registry", async () => {
    await setItems([item]);
    const line = list.selectList.getElement().querySelector(".primary-line");
    assert.ok(line.classList.contains("icon-file-text"));

    iconRegistration = lumine.icons.addProvider(
      {
        id: "latex-tools-observed-files-spec",
        handles: ["path"],
        usesContext: true,
        iconFor(target) {
          return target.context === "latex-tools-observed-files"
            ? Icon.classes(["icon-flame"])
            : null;
        },
      },
      { priority: 100 },
    );
    assert.ok(line.classList.contains("icon-flame"));
  });

  it("derives its item and list actions from command registrations and the keymap", () => {
    list.selectListHost.getPanel();
    setItems([item]);
    const actions = list.selectList.getAvailableActions();
    const byCommand = new Map(actions.map((action) => [action.command, action]));

    assert.deepEqual(
      actions.map((action) => action.command),
      [
        "latex-tools:open-selected-file",
        "latex-tools:open",
        "latex-tools:open-external",
        "latex-tools:show-in-folder",
        "latex-tools:unobserve-selected-file",
        "latex-tools:clear-all-observed-files",
        "select-list:toggle-keep-open",
      ],
    );

    const open = byCommand.get("latex-tools:open-selected-file");
    assert.equal(open.name, "Open Selected File");
    assert.equal(
      open.description,
      "Open the selected observed file, reusing its pane if it is already open.",
    );
    assert.equal(open.primary, true);
    assert.equal(open.context, "item");

    const unobserve = byCommand.get("latex-tools:unobserve-selected-file");
    assert.equal(unobserve.name, "Unobserve Selected File");
    assert.equal(
      unobserve.description,
      "Stop compiling the selected file on save and drop it from this list.",
    );
    assert.deepEqual(unobserve.keystrokes, [process.platform === "darwin" ? "cmd-d" : "ctrl-d"]);
    // Resolve at the query editor: an ancestor binding loses to select-word.
    assert.equal(
      lumine.keymaps.findKeyBindings({
        target: list.selectList.getQueryEditor().getElement(),
        keystrokes: unobserve.keystrokes[0],
      })[0]?.command,
      "latex-tools:unobserve-selected-file",
    );
    assert.equal(unobserve.context, "item");

    const clear = byCommand.get("latex-tools:clear-all-observed-files");
    assert.equal(clear.description, "Stop building every file that was set to build on save.");
    assert.deepEqual(clear.keystrokes, []);
    assert.equal(clear.context, "dialog");
    assert.equal(clear.tone, "danger");
    assert.equal(list.selectList.getItemId(item), item.filePath);
  });

  it("keeps list actions without a selection and hides Clear All when the source is empty", () => {
    setItems([item]);
    list.selectList.setItems([]);

    assert.deepEqual(
      list.selectList.getAvailableActions().map((action) => action.command),
      ["latex-tools:clear-all-observed-files", "select-list:toggle-keep-open"],
    );

    setItems([]);
    assert.deepEqual(
      list.selectList.getAvailableActions().map(({ command }) => command),
      ["select-list:toggle-keep-open"],
    );
  });

  for (const keepOpen of [false, true]) {
    it(`removes the last observed file with keep-open mode ${keepOpen}`, async (t) => {
      let remaining = [item];
      t.mock.method(list, "buildItems", () => remaining);
      const unobserve = t.mock.method(list.mainModule, "setCompileOnSaveForFile", () => {
        remaining = [];
      });
      await list.selectList.reload();
      await list.selectList.setKeepOpen(keepOpen);

      await list.selectList.runAction("latex-tools:unobserve-selected-file");

      assert.deepEqual(
        unobserve.mock.calls.map((call) => call.arguments),
        [[item.filePath, false]],
      );
      assert.deepEqual(list.selectList.getItems(), []);
      assert.equal(list.selectListHost.isVisible(), keepOpen);
    });
  }

  it("shows the actions as a flow step and runs one against the master list", async (t) => {
    await list.show();
    await setItems([item]);

    await list.selectListHost.showActions();

    assert.deepEqual(lumine.workspace.getModalTrail(), ["Observed Files", "Actions"]);

    const spy = t.mock.method(list, "unobserveSelectedFile", () => {});
    lumine.workspace.popModal();
    await list.selectList.runAction("latex-tools:unobserve-selected-file");

    assert.ok(spy.mock.callCount() > 0);
    assert.ok(list.selectListHost.isVisible());
  });
});
