module.exports = class ObservedFilesList {
  constructor(mainModule) {
    this.mainModule = mainModule;
    this.launcherSelection = mainModule.launcherSelection;
    this.window = lumine.workspace.getFocusedWindow() ?? lumine.workspace.getMainWindow();
    this.items = [];

    this.selectListHost = lumine.workspace.addSelectList(
      {
        emptyMessage: "No files observed for compile-on-save",
        getItemId: (item) => item.filePath,
        source: { mode: "snapshot", load: ({ signal }) => this.loadSource(signal) },
        search: { getFilterText: (item) => item.displayPath },
        renderItem: (item, { filterKey, highlight }) => {
          return {
            primary: highlight(filterKey),
            secondary: item.rootDisplayPath ? `Root: ${item.rootDisplayPath}` : "Root: unresolved",
            didRender: (element) => {
              return lumine.icons.applyTo(
                element.querySelector(".primary-line"),
                {
                  path: item.filePath,
                  context: "latex-tools-observed-files",
                  hints: { directory: false },
                },
                { setData: false },
              );
            },
          };
        },
        commands: {
          "latex-tools:open-selected-file": {
            description: "Open the selected observed file, reusing its pane if it is already open.",
            didDispatch: (event) => this.openSelectedFile(event.detail.item),
          },
          "latex-tools:open": {
            description: "Choose how and where to open the selected observed file.",
            didDispatch: (event) => this.performPathAction(event.detail, "choose-opener"),
          },
          "latex-tools:open-external": {
            description: "Open the observed file in the configured external application.",
            didDispatch: (event) => this.performPathAction(event.detail, "open-external"),
          },
          "latex-tools:show-in-folder": {
            description: "Reveal the observed file in the system file manager.",
            didDispatch: (event) => this.performPathAction(event.detail, "show-in-folder"),
          },
          "latex-tools:unobserve-selected-file": {
            description: "Stop compiling the selected file on save and drop it from this list.",
            didDispatch: ({ detail }) => this.unobserveSelectedFile(detail.item, detail),
          },
        },
        actions: [
          {
            command: "latex-tools:open-selected-file",
            context: "item",
            primary: true,
            group: "File",
            disposition: "close",
            dispatch: "local",
          },
          {
            command: "latex-tools:open",
            context: "item",
            group: "File",
            disposition: "push",
            dispatch: "local",
          },
          {
            command: "latex-tools:open-external",
            context: "item",
            group: "File",
            disposition: "close",
            dispatch: "local",
          },
          {
            command: "latex-tools:show-in-folder",
            context: "item",
            group: "File",
            disposition: "close",
            dispatch: "local",
          },
          {
            command: "latex-tools:unobserve-selected-file",
            context: "item",
            group: "File",
            disposition: "stay",
            dispatch: "local",
          },
          {
            command: "latex-tools:clear-all-observed-files",
            context: "dialog",
            when: () => this.items.length > 0,
            group: "All Files",
            tone: "danger",
            disposition: "stay",
            dispatch: "workspace",
          },
        ],
      },
      {
        window: this.window,
        className: "latex-tools-observed-files-list",
        crumb: "Observed Files",
      },
    );
    this.selectList = this.selectListHost.getModel();
  }

  buildItems() {
    // Tasks stores and watches the resolved source. A changed magic comment,
    // rename or missing file must not relabel an existing observation.
    return this.mainModule.getCompileOnSaveFiles().map((filePath) => {
      const displayPath = this.displayPath(filePath);
      return {
        filePath,
        rootPath: filePath,
        displayPath,
        rootDisplayPath: displayPath,
      };
    });
  }

  displayPath(filePath) {
    const [projectPath, relativePath] = lumine.project.relativizePath(filePath);
    if (projectPath && relativePath) {
      return relativePath;
    }
    return filePath;
  }

  loadItems() {
    this.items = this.buildItems();
    return this.items;
  }

  async loadSource(signal) {
    const items = this.loadItems();
    const sorting = this.mainModule.sorting?.current;
    const ordered =
      sorting && items.length > 1
        ? await sorting.sortProjectPaths(items, { getPath: (item) => item.filePath, signal })
        : items;
    return { items: ordered, itemUpdateOptions: { selection: { mode: "preserve-position" } } };
  }

  refreshOrder() {
    if (this.selectListHost.isVisible()) void this.selectList.reload();
  }

  update() {
    if (this.mainModule.sorting?.current || this.selectList.isLoading())
      return this.selectList.reload();
    try {
      return this.selectList.setItems(this.loadItems(), {
        selection: { mode: "preserve-position" },
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  openSelectedFile(item = null) {
    item ??= this.selectList.getSelectedItem();
    if (!item) {
      return;
    }

    return lumine.workspace.open(item.filePath, {
      pane: this.window.getEditorContainer().getActivePane(),
      pending: lumine.config.get("core.allowPendingPaneItems"),
      searchAllPanes: true,
    });
  }

  performPathAction(context, mode) {
    const filePath = (context.item ?? this.selectList.getSelectedItem())?.filePath;
    if (!filePath) return;
    context.signal?.throwIfAborted();
    if (mode === "choose-opener") {
      const launcher = this.launcherSelection?.current;
      if (!launcher) throw new Error("The Launcher package is not available.");
      const pane = this.window.getEditorContainer().getActivePane();
      return launcher.open({ path: filePath, pane });
    }
    const external = this.mainModule.openExternalService;
    if (!external) throw new Error("The Open External service is not available.");
    return mode === "open-external"
      ? external.openExternal(filePath)
      : external.showInFolder(filePath);
  }

  async unobserveSelectedFile(item = this.selectList.getSelectedItem(), context) {
    if (!item) {
      return;
    }

    this.mainModule.setCompileOnSaveForFile(item.filePath, false);

    await this.update();
    if (this.items.length === 0) {
      this.selectList.requestDisposition("close", { context });
    }
  }

  show() {
    return this.selectListHost.show();
  }

  toggle() {
    return this.selectListHost.toggle();
  }

  destroy() {
    return this.selectListHost.destroy();
  }
};
