const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const { CompositeDisposable, Disposable } = require("lumine");

describe("latex-tools observed file opening gestures", () => {
  let list, host, model, external, scratch, selectedPath, rootPath, items, leases;

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    scratch = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "latex-tools-observed-gestures-")),
    );
    selectedPath = path.join(scratch, "second.tex");
    rootPath = path.join(scratch, "root.tex");
    const firstPath = path.join(scratch, "first.tex");
    for (const filePath of [firstPath, selectedPath, rootPath])
      fs.writeFileSync(filePath, "observed source\n");
    await lumine.packages.activatePackage("tasks");
    const pack = await lumine.packages.activatePackage("latex-tools");
    const currentRequire = createRequire(path.join(pack.path, "package.json"));
    const ObservedList = currentRequire("./lib/observed-list");
    list = new ObservedList(pack.mainModule);
    items = [firstPath, selectedPath].map((filePath) => ({
      filePath,
      displayPath: path.basename(filePath),
      rootPath,
      rootDisplayPath: path.basename(rootPath),
      outputDisplayPath: "output.pdf",
    }));
    t.mock.method(list, "buildItems", () => items);
    external = (await lumine.packages.activatePackage("open-external")).mainModule;
    t.mock.method(lumine.shell, "openPath", async () => "");
    t.mock.method(lumine.shell, "showItemInFolder", async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    leases = new CompositeDisposable();
    host = list.selectListHost;
    model = list.selectList;
    await host.show();
    await model.selectItemById(items[0].filePath);
  });

  afterEach(async () => {
    leases.dispose();
    await list.destroy();
    await lumine.packages.deactivatePackage("launcher");
    await lumine.packages.deactivatePackage("open-external");
    await lumine.packages.deactivatePackage("latex-tools");
    for (const pane of lumine.workspace.getPanes()) {
      for (const item of [...pane.getItems()]) {
        const itemPath = item.getPath?.() ?? item.getURI?.();
        if (itemPath?.startsWith(scratch + path.sep)) await pane.destroyItem(item);
      }
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), scratch);
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(".." + path.sep)
    )
      throw new Error("Observed fixture escaped its temporary root");
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function rowFor(filePath) {
    const index = model.getDisplayedItems().findIndex((item) => item.filePath === filePath);
    return model.getElement().querySelectorAll('[role="option"]')[index];
  }

  it("keeps the selected document while applying and withdrawing project order", async () => {
    const sorting = lumine.packages.serviceHub.provide("tree-view.sorting", "1.1.0", {
      onDidChange: () => new Disposable(),
      sortProjectPaths: async (records, { getPath }) => {
        assert.equal(getPath(records[1]), selectedPath);
        return records.toReversed();
      },
    });
    leases.add(sorting);
    await list.update();
    assert.deepEqual(model.getItems(), items.toReversed());
    assert.equal(model.getSelectedItem().filePath, items[0].filePath);
    sorting.dispose();
    await list.update();
    assert.deepEqual(model.getItems(), items);
  });

  it("selects the next filtered row when a refresh removes the selected file", async () => {
    items = [...items, { filePath: rootPath, displayPath: path.basename(rootPath) }];
    await list.update();
    await model.setQuery("tex");
    const [first, selected, next] = model.getFilteredItems();
    await model.selectItemById(selected.filePath);

    items = items.filter((item) => item.filePath !== selected.filePath);
    await list.update();

    assert.deepEqual(model.getFilteredItems(), [first, next]);
    assert.equal(model.getSelectedItem(), next);
  });

  it("keeps the selection empty when the active filter has no results", async () => {
    await model.setQuery("no-such-observed-file-987654321");
    await assert.doesNotReject(list.update());
    assert.equal(model.getSelectedItem(), null);
  });

  it("preserves a newer query while an observed source update settles", async () => {
    await model.setQuery("first");
    const updating = list.update();
    await model.clearQuery();
    await updating;
    assert.equal(model.getQuery(), "");
    assert.equal(model.getSelectedItem(), items[0]);
  });

  it("owns failures from a refresh started by a file observer", async (t) => {
    await model.setQuery("first");
    t.mock.method(
      model,
      "matchInWorker",
      (
        (error) => () =>
          Promise.reject(error)
      )(new Error("worker unavailable")),
    );
    const unhandled = [];
    const onRejection = (event) => unhandled.push(event.reason?.message);
    window.addEventListener("unhandledrejection", onRejection);
    try {
      void list.update();
      await conditionPromise(() => model.getStatus()?.message === "worker unavailable");
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(unhandled, []);
      await assert.rejects(
        list.update(),
        (error) => error instanceof Error && error.message === "worker unavailable",
      );
    } finally {
      window.removeEventListener("unhandledrejection", onRejection);
    }
  });

  function nextAction() {
    return new Promise((resolve) => {
      const lease = model.onDidFinishAction((result) => {
        lease.dispose();
        resolve(result);
      });
    });
  }

  async function click(modifiers = {}) {
    const finished = nextAction();
    rowFor(selectedPath)
      .querySelector(".primary-line")
      .dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...modifiers }),
      );
    const result = await finished;
    await flushMicrotasks();
    return result;
  }

  function provideLauncher(t) {
    const open = t.mock.fn(async () => {});
    const lease = lumine.packages.serviceHub.provide("launcher", "1.0.0", {
      open,
      create: async () => {},
    });
    leases.add(lease);
    return { open, lease };
  }

  it("pushes Launcher for the clicked source file instead of its compile root", async () => {
    const chooser = (await lumine.packages.activatePackage("launcher")).mainModule;
    const result = await click({ altKey: true });
    assert.equal(result.status, "success");
    assert.equal(result.command, "latex-tools:open");
    const child = chooser.pickers.get(host.window);
    assert.equal(child.context.path, selectedPath);
    assert.notEqual(child.context.path, rootPath);
    assert.equal(child.context.window, host.window);
    assert.equal(child.context.pane, host.window.getEditorContainer().getActivePane());
    const ids = child.host
      .getModel()
      .getItems()
      .map(({ id }) => id);
    assert.ok(ids.includes("open-external"));
    assert.ok(ids.includes("open-external:show"));
    assert.equal(child.host.isVisible(), true);
    assert.equal(host.isVisible(), false);
    assert.deepEqual(lumine.workspace.getModalTrail(), ["Observed Files", "Open"]);
    assert.equal(lumine.workspace.popModal(), true);
    await child.host.destroy();
    assert.equal(host.isVisible(), true);
    assert.equal(model.getSelectedItem().filePath, selectedPath);
  });

  it("opens the selected observed file through Alt-Enter", async () => {
    const chooser = (await lumine.packages.activatePackage("launcher")).mainModule;
    await model.selectItemById(selectedPath);
    const finished = nextAction();
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, "target", { value: model.getQueryEditor().getElement() });
    lumine.keymaps.handleKeyboardEvent(event);
    const result = await finished;
    assert.equal(result.command, "latex-tools:open");
    assert.equal(chooser.pickers.get(host.window).context.path, selectedPath);
  });

  it("keeps the list and reports an error when Launcher is unavailable", async () => {
    assert.equal(lumine.packages.isPackageActive("launcher"), false);

    const result = await click({ altKey: true });

    assert.equal(result.status, "error");
    assert.deepEqual(model.getStatus(), {
      type: "error",
      message: "The Launcher package is not available.",
    });
    assert.equal(host.isVisible(), true);
    assert.equal(model.getSelectedItem().filePath, selectedPath);
    assert.equal(lumine.packages.isPackageActive("launcher"), false);
  });

  it("uses the newest live Launcher service after either provider withdraws", async (t) => {
    const older = provideLauncher(t);
    const newer = provideLauncher(t);
    const options = { path: selectedPath, pane: host.window.getEditorContainer().getActivePane() };

    assert.equal((await click({ altKey: true })).status, "success");
    assert.deepEqual(globalThis.callArgs(newer.open), [[options]]);
    assert.equal(older.open.mock.callCount(), 0);

    newer.lease.dispose();
    assert.equal((await click({ altKey: true })).status, "success");
    assert.deepEqual(globalThis.callArgs(older.open), [[options]]);

    const replacement = provideLauncher(t);
    older.lease.dispose();
    assert.equal((await click({ altKey: true })).status, "success");
    assert.deepEqual(globalThis.callArgs(replacement.open), [[options]]);
    assert.equal(older.open.mock.callCount(), 1);
    assert.equal(newer.open.mock.callCount(), 1);
  });

  it("uses the list window's pane when another window has the active document pane", async (t) => {
    const { open } = provideLauncher(t);
    const pane = host.window.getEditorContainer().getActivePane();
    const otherWindow = await lumine.workspace.openEditorWindow({ show: false });
    try {
      const otherPane = otherWindow.getEditorContainer().getActivePane();
      otherPane.activate();
      assert.equal(lumine.workspace.getCenter().getActivePane(), otherPane);

      assert.equal((await click({ altKey: true })).status, "success");
      assert.deepEqual(globalThis.callArgs(open), [[{ path: selectedPath, pane }]]);
    } finally {
      await lumine.workspace.closeEditorWindow(otherWindow);
    }
  });

  it("does not call opening services for already cancelled actions", (t) => {
    const { open } = provideLauncher(t);
    const externalOpen = t.mock.method(external, "openExternal", () => {});
    const show = t.mock.method(external, "showInFolder", () => {});
    const signal = AbortSignal.abort();

    for (const mode of ["choose-opener", "open-external", "show-in-folder"]) {
      assert.throws(
        () => list.performPathAction({ item: items[1], signal }, mode),
        (error) => error === signal.reason,
      );
    }
    assert.equal(open.mock.callCount(), 0);
    assert.equal(externalOpen.mock.callCount(), 0);
    assert.equal(show.mock.callCount(), 0);
  });

  for (const pending of [false, true])
    it("keeps ordinary clicks on the default opener with previews " + pending, async (t) => {
      lumine.config.set("core.allowPendingPaneItems", pending);
      const open = t.mock.method(lumine.workspace, "open");
      const result = await click();
      assert.equal(result.command, "latex-tools:open-selected-file");
      assert.equal(open.mock.calls.at(-1).arguments[0], selectedPath);
      assert.equal(open.mock.calls.at(-1).arguments[1].pending, pending);
      const editor = await open.mock.calls.at(-1).result;
      assert.equal(editor.getText(), "observed source\n");
      assert.equal(lumine.workspace.paneForItem(editor).getPendingItem() === editor, pending);
    });

  for (const [modifiers, method, shellMethod, command] of [
    [{ ctrlKey: true, altKey: true }, "openExternal", "openPath", "open-external"],
    [{ altKey: true, shiftKey: true }, "showInFolder", "showItemInFolder", "show-in-folder"],
  ])
    it("runs " + command + " exactly once for the clicked source file", async (t) => {
      const workspaceOpen = t.mock.method(lumine.workspace, "open", () => {});
      const decline = t.mock.fn(async () => {});
      leases.add(external.registerHandler({ priority: 100, [method]: decline }));
      const result = await click(modifiers);
      assert.equal(result.status, "success");
      assert.equal(result.command, "latex-tools:" + command);
      assert.deepEqual(globalThis.callArgs(decline), [[selectedPath]]);
      assert.deepEqual(globalThis.callArgs(lumine.shell[shellMethod]), [[selectedPath]]);
      assert.equal(workspaceOpen.mock.callCount(), 0);
      assert.deepEqual(lumine.workspace.getPaneItems(), []);
      assert.equal(lumine.application.openWindow.mock.callCount(), 0);
    });

  it("routes actions to the newest available service and reports the last withdrawal", async (t) => {
    await lumine.packages.deactivatePackage("open-external");
    const workspaceOpen = t.mock.method(lumine.workspace, "open", () => {});
    const offer = () => {
      const api = {
        openExternal: t.mock.fn(async () => ""),
        showInFolder: t.mock.fn(async () => ""),
        registerHandler: () => new Disposable(),
      };
      const lease = lumine.packages.serviceHub.provide("open-external", "1.0.0", api);
      leases.add(lease);
      return { api, lease };
    };
    const older = offer();
    const newer = offer();

    assert.equal((await click({ ctrlKey: true, altKey: true })).status, "success");
    assert.deepEqual(globalThis.callArgs(newer.api.openExternal), [[selectedPath]]);
    assert.equal(older.api.openExternal.mock.callCount(), 0);

    newer.lease.dispose();
    await host.show();
    assert.equal((await click({ altKey: true, shiftKey: true })).status, "success");
    assert.deepEqual(globalThis.callArgs(older.api.showInFolder), [[selectedPath]]);
    assert.equal(newer.api.showInFolder.mock.callCount(), 0);

    older.lease.dispose();
    await host.show();
    const result = await click({ altKey: true, shiftKey: true });
    assert.equal(result.status, "error");
    assert.deepEqual(model.getStatus(), {
      type: "error",
      message: "The Open External service is not available.",
    });
    assert.equal(host.isVisible(), true);
    assert.equal(model.getSelectedItem().filePath, selectedPath);
    assert.equal(older.api.showInFolder.mock.callCount(), 1);
    assert.equal(workspaceOpen.mock.callCount(), 0);
    assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
  });

  it("retains native error state and the picker when a system action fails", async (t) => {
    t.mock.method(
      external,
      "showInFolder",
      (
        (error) => () =>
          Promise.reject(error)
      )(new Error("Reveal failed")),
    );
    const result = await click({ altKey: true, shiftKey: true });
    assert.equal(result.status, "error");
    assert.deepEqual(model.getStatus(), { type: "error", message: "Reveal failed" });
    assert.equal(host.isVisible(), true);
  });

  it("removes row modifier handlers when filtering retires the row", async (t) => {
    const { open } = provideLauncher(t);
    const retired = rowFor(selectedPath);
    await model.setQuery("first");
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
      altKey: true,
    });
    retired.querySelector(".primary-line").dispatchEvent(event);
    await flushMicrotasks();
    assert.equal(event.defaultPrevented, false);
    assert.equal(open.mock.callCount(), 0);
  });

  it("binds the standard local Enter variants and advertises no F12 aliases", () => {
    const input = model.getQueryEditor().getElement();
    for (const [key, command] of [
      ["alt-enter", "open"],
      ["ctrl-alt-enter", "open-external"],
      ["alt-shift-enter", "show-in-folder"],
    ])
      assert.equal(
        lumine.keymaps.findKeyBindings({ target: input, keystrokes: key })[0]?.command,
        "latex-tools:" + command,
      );
    const actions = model.getAvailableActions();
    for (const command of ["open-external", "show-in-folder"]) {
      assert.equal(
        actions
          .find((action) => action.command === "latex-tools:" + command)
          .keystrokes.some((key) => key.includes("f12")),
        false,
      );
    }
  });

  for (const ctrlKey of [false, true])
    it(
      "uses " + (ctrlKey ? "Ctrl-Shift-click" : "Shift-click") + " only to select the clicked row",
      async (t) => {
        const open = t.mock.method(lumine.workspace, "open");
        const launcher = provideLauncher(t);
        const actions = t.mock.fn();
        const lease = model.onDidFinishAction(actions);
        const event = new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          button: 0,
          shiftKey: true,
          ctrlKey,
        });
        rowFor(selectedPath).querySelector(".primary-line").dispatchEvent(event);
        await flushMicrotasks();
        lease.dispose();
        assert.equal(model.getSelectedItem().filePath, selectedPath);
        assert.equal(event.defaultPrevented, true);
        assert.equal(actions.mock.callCount(), 0);
        assert.equal(host.isVisible(), true);
        assert.equal(lumine.application.openWindow.mock.callCount(), 0);
        assert.equal(launcher.open.mock.callCount(), 0);
        assert.equal(open.mock.callCount(), 0);
        assert.equal(lumine.shell.openPath.mock.callCount(), 0);
        assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
      },
    );

  it("exposes no Open Pending command or obsolete Enter alias", () => {
    const input = model.getQueryEditor().getElement();
    assert.equal(
      lumine.commands
        .findCommands({ target: input })
        .some(({ name }) => name === "latex-tools:open-pending"),
      false,
    );
    for (const keystrokes of ["shift-enter", "ctrl-shift-enter"]) {
      assert.equal(
        lumine.keymaps
          .findKeyBindings({ target: input, keystrokes })
          .some((binding) => binding.command.startsWith("latex-tools:")),
        false,
      );
    }
  });
});
