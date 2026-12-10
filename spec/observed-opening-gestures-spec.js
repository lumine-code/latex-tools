const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const { CompositeDisposable, Disposable } = require("lumine");

describe("latex-tools observed file opening gestures", () => {
  let list, host, model, external, scratch, selectedPath, rootPath, items, leases;

  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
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
    spyOn(list, "buildItems").and.callFake(() => items);
    external = (await lumine.packages.activatePackage("open-external")).mainModule;
    spyOn(lumine.shell, "openPath").and.resolveTo("");
    spyOn(lumine.shell, "showItemInFolder").and.resolveTo();
    spyOn(lumine.application, "openWindow").and.resolveTo();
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

  it("selects the next filtered row when a refresh removes the selected file", async () => {
    items = [...items, { filePath: rootPath, displayPath: path.basename(rootPath) }];
    await list.update();
    await model.setQuery("tex");
    const [first, selected, next] = model.getFilteredItems();
    await model.selectItemById(selected.filePath);

    items = items.filter((item) => item.filePath !== selected.filePath);
    await list.update();

    expect(model.getFilteredItems()).toEqual([first, next]);
    expect(model.getSelectedItem()).toBe(next);
  });

  it("keeps the selection empty when the active filter has no results", async () => {
    await model.setQuery("no-such-observed-file-987654321");
    await expectAsync(list.update()).toBeResolved();
    expect(model.getSelectedItem()).toBeNull();
  });

  it("preserves a newer query while an observed source update settles", async () => {
    await model.setQuery("first");
    const updating = list.update();
    await model.clearQuery();
    await updating;
    expect(model.getQuery()).toBe("");
    expect(model.getSelectedItem()).toBe(items[0]);
  });

  it("owns failures from a refresh started by a file observer", async () => {
    await model.setQuery("first");
    spyOn(model, "matchInWorker").and.rejectWith(new Error("worker unavailable"));
    const unhandled = [];
    const onRejection = (event) => unhandled.push(event.reason?.message);
    window.addEventListener("unhandledrejection", onRejection);
    try {
      void list.update();
      await conditionPromise(() => model.getStatus()?.message === "worker unavailable");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
      await expectAsync(list.update()).toBeRejectedWithError("worker unavailable");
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

  function provideLauncher() {
    const open = jasmine.createSpy("launcher.open").and.resolveTo();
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
    expect(result.status).toBe("success");
    expect(result.command).toBe("latex-tools:open");
    const child = chooser.pickers.get(host.window);
    expect(child.context.path).toBe(selectedPath);
    expect(child.context.path).not.toBe(rootPath);
    expect(child.context.window).toBe(host.window);
    expect(child.context.pane).toBe(host.window.getEditorContainer().getActivePane());
    expect(
      child.host
        .getModel()
        .getItems()
        .map(({ id }) => id),
    ).toEqual(jasmine.arrayContaining(["open-external", "open-external:show"]));
    expect(child.host.isVisible()).toBe(true);
    expect(host.isVisible()).toBe(false);
    expect(lumine.workspace.getModalTrail()).toEqual(["Observed Files", "Open"]);
    expect(lumine.workspace.popModal()).toBe(true);
    await child.host.destroy();
    expect(host.isVisible()).toBe(true);
    expect(model.getSelectedItem().filePath).toBe(selectedPath);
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
    expect(result.command).toBe("latex-tools:open");
    expect(chooser.pickers.get(host.window).context.path).toBe(selectedPath);
  });

  it("keeps the list and reports an error when Launcher is unavailable", async () => {
    expect(lumine.packages.isPackageActive("launcher")).toBe(false);

    const result = await click({ altKey: true });

    expect(result.status).toBe("error");
    expect(model.getStatus()).toEqual({
      type: "error",
      message: "The Launcher package is not available.",
    });
    expect(host.isVisible()).toBe(true);
    expect(model.getSelectedItem().filePath).toBe(selectedPath);
    expect(lumine.packages.isPackageActive("launcher")).toBe(false);
  });

  it("uses the newest live Launcher service after either provider withdraws", async () => {
    const older = provideLauncher();
    const newer = provideLauncher();
    const options = { path: selectedPath, pane: host.window.getEditorContainer().getActivePane() };

    expect((await click({ altKey: true })).status).toBe("success");
    expect(newer.open).toHaveBeenCalledOnceWith(options);
    expect(older.open).not.toHaveBeenCalled();

    newer.lease.dispose();
    expect((await click({ altKey: true })).status).toBe("success");
    expect(older.open).toHaveBeenCalledOnceWith(options);

    const replacement = provideLauncher();
    older.lease.dispose();
    expect((await click({ altKey: true })).status).toBe("success");
    expect(replacement.open).toHaveBeenCalledOnceWith(options);
    expect(older.open).toHaveBeenCalledTimes(1);
    expect(newer.open).toHaveBeenCalledTimes(1);
  });

  it("uses the list window's pane when another window has the active document pane", async () => {
    const { open } = provideLauncher();
    const pane = host.window.getEditorContainer().getActivePane();
    const otherWindow = await lumine.workspace.openEditorWindow({ show: false });
    try {
      const otherPane = otherWindow.getEditorContainer().getActivePane();
      otherPane.activate();
      expect(lumine.workspace.getCenter().getActivePane()).toBe(otherPane);

      expect((await click({ altKey: true })).status).toBe("success");
      expect(open).toHaveBeenCalledOnceWith({ path: selectedPath, pane });
    } finally {
      await lumine.workspace.closeEditorWindow(otherWindow);
    }
  });

  it("does not call opening services for already cancelled actions", () => {
    const { open } = provideLauncher();
    const externalOpen = spyOn(external, "openExternal");
    const show = spyOn(external, "showInFolder");
    const signal = AbortSignal.abort();

    for (const mode of ["choose-opener", "open-external", "show-in-folder"]) {
      expect(() => list.performPathAction({ item: items[1], signal }, mode)).toThrowMatching(
        (error) => error === signal.reason,
      );
    }
    expect(open).not.toHaveBeenCalled();
    expect(externalOpen).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });

  for (const pending of [false, true])
    it("keeps ordinary clicks on the default opener with previews " + pending, async () => {
      lumine.config.set("core.allowPendingPaneItems", pending);
      const open = spyOn(lumine.workspace, "open").and.callThrough();
      const result = await click();
      expect(result.command).toBe("latex-tools:open-selected-file");
      expect(open.calls.mostRecent().args[0]).toBe(selectedPath);
      expect(open.calls.mostRecent().args[1].pending).toBe(pending);
      const editor = await open.calls.mostRecent().returnValue;
      expect(editor.getText()).toBe("observed source\n");
      expect(lumine.workspace.paneForItem(editor).getPendingItem() === editor).toBe(pending);
    });

  for (const [modifiers, method, shellMethod, command] of [
    [{ ctrlKey: true, altKey: true }, "openExternal", "openPath", "open-external"],
    [{ altKey: true, shiftKey: true }, "showInFolder", "showItemInFolder", "show-in-folder"],
  ])
    it("runs " + command + " exactly once for the clicked source file", async () => {
      const workspaceOpen = spyOn(lumine.workspace, "open");
      const decline = jasmine.createSpy("external handler").and.resolveTo(undefined);
      leases.add(external.registerHandler({ priority: 100, [method]: decline }));
      const result = await click(modifiers);
      expect(result.status).toBe("success");
      expect(result.command).toBe("latex-tools:" + command);
      expect(decline).toHaveBeenCalledOnceWith(selectedPath);
      expect(lumine.shell[shellMethod]).toHaveBeenCalledOnceWith(selectedPath);
      expect(workspaceOpen).not.toHaveBeenCalled();
      expect(lumine.workspace.getPaneItems()).toEqual([]);
      expect(lumine.application.openWindow).not.toHaveBeenCalled();
    });

  it("routes actions to the newest available service and reports the last withdrawal", async () => {
    await lumine.packages.deactivatePackage("open-external");
    const workspaceOpen = spyOn(lumine.workspace, "open");
    const offer = (name) => {
      const api = {
        openExternal: jasmine.createSpy(`${name} open`).and.resolveTo(""),
        showInFolder: jasmine.createSpy(`${name} reveal`).and.resolveTo(""),
        registerHandler: () => new Disposable(),
      };
      const lease = lumine.packages.serviceHub.provide("open-external", "1.0.0", api);
      leases.add(lease);
      return { api, lease };
    };
    const older = offer("older");
    const newer = offer("newer");

    expect((await click({ ctrlKey: true, altKey: true })).status).toBe("success");
    expect(newer.api.openExternal).toHaveBeenCalledOnceWith(selectedPath);
    expect(older.api.openExternal).not.toHaveBeenCalled();

    newer.lease.dispose();
    await host.show();
    expect((await click({ altKey: true, shiftKey: true })).status).toBe("success");
    expect(older.api.showInFolder).toHaveBeenCalledOnceWith(selectedPath);
    expect(newer.api.showInFolder).not.toHaveBeenCalled();

    older.lease.dispose();
    await host.show();
    const result = await click({ altKey: true, shiftKey: true });
    expect(result.status).toBe("error");
    expect(model.getStatus()).toEqual({
      type: "error",
      message: "The Open External service is not available.",
    });
    expect(host.isVisible()).toBe(true);
    expect(model.getSelectedItem().filePath).toBe(selectedPath);
    expect(older.api.showInFolder).toHaveBeenCalledTimes(1);
    expect(workspaceOpen).not.toHaveBeenCalled();
    expect(lumine.shell.openPath).not.toHaveBeenCalled();
    expect(lumine.shell.showItemInFolder).not.toHaveBeenCalled();
  });

  it("retains native error state and the picker when a system action fails", async () => {
    spyOn(external, "showInFolder").and.rejectWith(new Error("Reveal failed"));
    const result = await click({ altKey: true, shiftKey: true });
    expect(result.status).toBe("error");
    expect(model.getStatus()).toEqual({ type: "error", message: "Reveal failed" });
    expect(host.isVisible()).toBe(true);
  });

  it("removes row modifier handlers when filtering retires the row", async () => {
    const { open } = provideLauncher();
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
    expect(event.defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it("binds the standard local Enter variants and advertises no F12 aliases", () => {
    const input = model.getQueryEditor().getElement();
    for (const [key, command] of [
      ["alt-enter", "open"],
      ["ctrl-alt-enter", "open-external"],
      ["alt-shift-enter", "show-in-folder"],
    ])
      expect(lumine.keymaps.findKeyBindings({ target: input, keystrokes: key })[0]?.command).toBe(
        "latex-tools:" + command,
      );
    const actions = model.getAvailableActions();
    for (const command of ["open-external", "show-in-folder"]) {
      expect(
        actions
          .find((action) => action.command === "latex-tools:" + command)
          .keystrokes.some((key) => key.includes("f12")),
      ).toBe(false);
    }
  });

  for (const ctrlKey of [false, true])
    it(
      "uses " + (ctrlKey ? "Ctrl-Shift-click" : "Shift-click") + " only to select the clicked row",
      async () => {
        const open = spyOn(lumine.workspace, "open").and.callThrough();
        const launcher = provideLauncher();
        const actions = jasmine.createSpy("finished action");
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
        expect(model.getSelectedItem().filePath).toBe(selectedPath);
        expect(event.defaultPrevented).toBe(true);
        expect(actions).not.toHaveBeenCalled();
        expect(host.isVisible()).toBe(true);
        expect(lumine.application.openWindow).not.toHaveBeenCalled();
        expect(launcher.open).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
        expect(lumine.shell.openPath).not.toHaveBeenCalled();
        expect(lumine.shell.showItemInFolder).not.toHaveBeenCalled();
      },
    );

  it("exposes no Open Pending command or obsolete Enter alias", () => {
    const input = model.getQueryEditor().getElement();
    expect(
      lumine.commands
        .findCommands({ target: input })
        .some(({ name }) => name === "latex-tools:open-pending"),
    ).toBe(false);
    for (const keystrokes of ["shift-enter", "ctrl-shift-enter"]) {
      expect(
        lumine.keymaps
          .findKeyBindings({ target: input, keystrokes })
          .some((binding) => binding.command.startsWith("latex-tools:")),
      ).toBe(false);
    }
  });
});
