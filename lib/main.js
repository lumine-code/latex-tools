const { CompositeDisposable, Disposable, Emitter, ServiceSelection } = require("lumine");
const path = require("path");
let operationRuntime;
const getOperationRuntime = () =>
  (operationRuntime ||= require("./operations")({ path, normalizePathForTex }));

async function waitForResult(promise, signal) {
  if (!signal) return promise;
  const { promise: cancelled, resolve } = Promise.withResolvers();
  const stop = () => resolve(null);
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([cancelled, promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

function clearPendingPreview(editor) {
  if (!editor) return;
  const pane = lumine.workspace.paneForItem(editor);
  if (pane?.getPendingItem() === editor) pane.clearPendingItem();
}

const isTexPath = (filePath) => typeof filePath === "string" && /\.tex$/i.test(filePath);

function normalizePathForTex(filePath) {
  const normalizedPath = path.normalize(filePath);
  return process.platform === "win32" ? normalizedPath.toLowerCase() : normalizedPath;
}

/**
 * LaTeX Tools Package
 * Provides LaTeX compilation, PDF viewing, and error parsing.
 * Supports latexmk compilation, SyncTeX synchronization, compile-on-save,
 * and integration with linter and open-external packages.
 */
module.exports = {
  provideBreadcrumbsControls() {
    return {
      supportsItem(item) {
        return (
          lumine.workspace.isTextEditor(item) &&
          !item.isMini() &&
          !item.isDestroyed() &&
          isTexPath(item.getPath())
        );
      },
      createControls: ({ item, createCommandGroup }) =>
        createCommandGroup({
          label: "LaTeX",
          set: "svg",
          className: "latex-tools-breadcrumb-controls",
          target: item.getElement(),
          actions: [
            { command: "latex-tools:compile", title: "Compile", icon: "run" },
            { command: "latex-tools:interrupt", title: "Stop Compilation", icon: "stop" },
            {
              command: "latex-tools:toggle-compile-on-save",
              title: "Compile on Save",
              icon: "reload",
              toggle: true,
            },
            {
              command: "latex-tools:open-pdf",
              title: "Open PDF",
              icon: "eye",
              divider: true,
            },
            {
              command: "latex-tools:split-pdf-source",
              title: "Open PDF Beside Source",
              icon: "split",
            },
            {
              command: "latex-tools:synctex",
              title: "SyncTeX: Show Current Line in PDF",
              icon: "search",
            },
          ],
          onDidChange: (update) =>
            new CompositeDisposable(
              this.pdfBuildEvents.on("builds", update),
              this.pdfBuildEvents.on("root", (source) => {
                if (!source || item.getPath() === source) update();
              }),
              item.onDidChangePath(update),
            ),
        }),
    };
  },

  provideBackgroundTips() {
    return {
      packageName: "latex-tools",
      tips: [
        "You can compile the LaTeX document you are editing with {{ 'latex-tools:compile' | keystroke }}",
      ],
    };
  },

  subscriptions: null,
  buildService: null,
  observedFilesList: null,
  pendingPdfOpens: null,

  /**
   * Activates the package and registers LaTeX commands.
   * @param {Object} state - Serialized state from previous session
   */
  activate() {
    this.subscriptions = new CompositeDisposable();
    const refreshOrder = () => {
      this.observedFilesList?.refreshOrder();
    };
    let orderSubscription;
    this.sorting = new ServiceSelection({
      onDidChange(service) {
        orderSubscription?.dispose();
        orderSubscription = service?.onDidChange(refreshOrder, { project: true });
        refreshOrder();
      },
    });
    this.subscriptions.add(this.sorting, new Disposable(() => orderSubscription?.dispose()));
    const lifetime = (this.lifetime = new AbortController());
    this.documentRequests = new WeakMap();
    this.discovery = new AbortController();
    const resetDiscovery = () => {
      this.discovery.abort();
      this.discovery = new AbortController();
      this.commandRoots.clear();
      this.refreshObservedFiles();
      this.pdfBuildEvents.emit("root");
    };
    this.subscriptions.add(
      new Disposable(() => this.discovery.abort()),
      lumine.project.onDidChangePaths(resetDiscovery),
      lumine.config.onDidChange("core.customFileTypes", resetDiscovery),
    );
    this.subscriptions.add(new Disposable(() => lifetime.abort()));
    this.pdfBuildEvents = new Emitter();
    this.subscriptions.add(this.pdfBuildEvents);
    this.launcherSelection = new ServiceSelection();
    this.externalSelection = new ServiceSelection({
      onDidChange: () => lumine.commands.invalidateAvailability(),
    });
    this.buildEdges = new Map();
    this.buildService = null;
    // Constructing the observed-files SelectList walks the workspace view
    // graph and creates a modal host. It is not needed to register commands
    // or services, so create it on first use.
    this.observedFilesList = null;
    this._ensureObservedFilesList = () => {
      if (!this.observedFilesList) {
        const ObservedFilesList = require("./observed-list");
        this.observedFilesList = new ObservedFilesList(this);
      }
      return this.observedFilesList;
    };
    this.diagnosticPathCache = new Map();
    this.outputLayouts = new Map();
    this.pdfTargets = new Map();
    this.commandRoots = new Map(); // Populated only while resolving a real TeX operation.
    this.pendingPdfOpens = new Map();

    // Register commands
    this.subscriptions.add(
      // These workspace operations deliberately resolve the current document
      // while another surface has focus. Editor shortcuts keep their grammar
      // scope, and handlers guard the saved LaTeX source they operate on.
      lumine.commands.add("lumine-workspace", {
        "latex-tools:compile": {
          description: "Build this document with latexmk and open the result.",
          isAvailable: (event) => this.isCommandAvailable(event, "compile"),
          didDispatch: (event) => this.compile(event),
        },
        "latex-tools:split-pdf-source": {
          description: "Open the PDF or its source in the adjacent pane.",
          isAvailable: (event) => this.isCommandAvailable(event),
          didDispatch: (event) => this.openDocumentPair(event),
        },
        "latex-tools:open-pdf": {
          description: "Open the built PDF in the editor's own viewer.",
          isAvailable: (event) => this.isCommandAvailable(event),
          didDispatch: (event) => this.openPdf(event),
        },
        "latex-tools:open-pdf-external": {
          description: "Open the built PDF in the system PDF viewer.",
          isAvailable: (event) =>
            Boolean(this.openExternalService && this.isCommandAvailable(event)),
          didDispatch: (event) => this.openPdfExternal(event),
        },
        "latex-tools:clean": {
          description: "Delete the auxiliary files latexmk generated.",
          isAvailable: (event) => this.isCommandAvailable(event, "clean"),
          didDispatch: (event) => this.clean(event),
        },
        "latex-tools:clean-linter": {
          description: "Drop the messages the last build reported.",
          isAvailable: () => this.getLogMessages().length > 0,
          didDispatch: () => this.cleanLinter(),
        },
        "latex-tools:interrupt": {
          description: "Stop the build of this document.",
          isAvailable: (event) => this.isCommandAvailable(event, "interrupt"),
          didDispatch: (event) => this.interrupt(event),
        },
        "latex-tools:interrupt-all": {
          description: "Stop every build now running.",
          isAvailable: () => this.getActiveBuilds().length > 0,
          didDispatch: () => this.interruptAll(),
        },
        "latex-tools:kill-and-clean": {
          description: "Stop the running build and delete its auxiliary files.",
          isAvailable: (event) => this.isCommandAvailable(event, "clean"),
          didDispatch: (event) => this.killAndClean(event),
        },
        "latex-tools:toggle-compile-on-save": {
          description: "Build this document again whenever it is saved.",
          checked: (event) => {
            const { filePath, rootPath } = this.commandDocument(event);
            return Boolean(filePath && this.isCompileOnSaveEnabledForFile(filePath, rootPath));
          },
          isAvailable: (event) => Boolean(this.buildService && this.isCommandAvailable(event)),
          didDispatch: (event) => this.toggleCompileOnSave(event),
        },
        "latex-tools:synctex": {
          description: "Jump the PDF view to the line the cursor is on.",
          isAvailable: (event) => Boolean(isTexPath(this.commandEditor(event)?.getPath())),
          didDispatch: (event) => this.synctex(event),
        },
        "latex-tools:global-rc": {
          description: "Open the latexmkrc that applies to every project.",
          didDispatch: () => this.openLatexmkrc(),
        },
        "latex-tools:observed-files": {
          description: "List the files being built on save, and stop any of them.",
          didDispatch: () => this.showObservedFiles(),
        },
        "latex-tools:clear-all-observed-files": {
          description: "Stop building every file that was set to build on save.",
          isAvailable: () => this.getCompileOnSaveFiles().length > 0,
          didDispatch: () => this.clearCompileOnSaveFiles(),
        },
      }),
    );
  },

  /**
   * Deactivates the package and cleans up resources.
   */
  deactivate() {
    this.launcherSelection?.dispose();
    this.externalSelection?.dispose();
    this.clearPendingPdfOpens();
    this.subscriptions?.dispose();
    this.buildService = null;
    this.buildEdges?.clear();
    this.diagnosticPathCache?.clear();
    this.outputLayouts?.clear();
    this.pdfTargets?.clear();
    this.observedFilesList?.destroy();
    this.observedFilesList = null;
    this._ensureObservedFilesList = null;
  },

  _activeCenterItem() {
    return lumine.workspace.getCenter?.().getActivePaneItem?.() || null;
  },

  commandEditor(event) {
    const editor = event?.context
      ? event.context.embeddedEditor
      : (lumine.workspace.getTextEditorForElement(event?.target, { includeMini: false }) ??
        (event?.target
          ? lumine.workspace
              .getWindowForElement(event.target)
              ?.getEditorContainer()
              .getActiveEmbeddedTextEditor()
          : lumine.workspace.getActiveTextEditor()));
    return editor && !editor.isDestroyed() ? editor : null;
  },

  editorForPath(filePath, context) {
    return lumine.workspace.getTextEditorForPath(filePath, {
      pane: context?.documentPane,
      window: context?.window,
      resolveSymlinks: true,
    });
  },

  isCommandAvailable(event, kind) {
    const { filePath, rootPath } = this.commandDocument(event);
    if (!isTexPath(filePath) || (kind === "compile" && !this.buildService)) return false;
    if (kind === "clean") return typeof this.buildService?.withOutputLocks === "function";
    const root = rootPath ?? this.commandRoots.get(filePath) ?? filePath;
    const running = this.checkBuildStatus(root);
    if (kind === "interrupt") return running;
    return kind !== "compile" || !running;
  },

  commandDocument(event) {
    const context =
      event?.context ?? (event?.target && lumine.workspace.resolveCommandContext(event));
    const editor = context ? context.embeddedEditor : this.commandEditor(event);
    const item = context ? context.documentItem : this._activeCenterItem();
    const itemPath = item?.getPath?.() ?? item?.filePath;
    const pdf = Boolean(itemPath && /\.pdf$/i.test(itemPath));
    const association = pdf
      ? (this.buildService?.getArtifactTarget(itemPath) ??
        this.pdfTargets.get(normalizePathForTex(itemPath)))
      : null;
    const filePath = pdf
      ? association
        ? association.providerId === "latex-tools"
          ? association.filePath
          : null
        : itemPath.replace(/\.pdf$/i, ".tex")
      : editor?.getPath();
    return {
      context,
      editor: pdf ? null : editor,
      filePath,
      pdf,
      rootPath: association && filePath,
      artifactPath: association ? itemPath : null,
    };
  },

  // Supersede work in the invoking window only. Other windows can work on
  // different documents while this one's file reads are outstanding.
  beginDocumentCommand(event) {
    const document = this.commandDocument(event);
    const { editor, context } = document;
    const window =
      context?.window ??
      lumine.workspace.getWindowForElement(event?.target) ??
      lumine.workspace.getMainWindow();
    this.documentRequests.get(window)?.abort();
    const request = new AbortController();
    this.documentRequests.set(window, request);
    const signal = AbortSignal.any([request.signal, this.discovery.signal]);
    const item = context?.documentItem;
    const itemPath = item?.getPath?.() ?? item?.filePath;
    const editorPath = editor?.getPath();
    const service = this.buildService;
    const current = () =>
      !signal.aborted &&
      service === this.buildService &&
      !window.isDestroyed?.() &&
      !item?.isDestroyed?.() &&
      (item?.getPath?.() ?? item?.filePath) === itemPath &&
      !editor?.isDestroyed?.() &&
      editor?.getPath() === editorPath;
    return {
      ...document,
      current,
      resolveRoot: async (source = editor) => {
        const cancel = () => request.abort();
        const changes = source?.getBuffer?.()?.onDidChange?.(({ origin }) => {
          // Disk revisions are checked independently by root discovery.
          if (origin !== "reload") cancel();
        });
        const closed = source?.onDidDestroy?.(cancel);
        const renamed = source?.onDidChangePath?.(() => {
          if (source.getPath() !== document.filePath) cancel();
        });
        try {
          const root =
            document.rootPath || (await this.getRootFilePathAsync(document.filePath, signal));
          return current() ? root : null;
        } finally {
          changes?.dispose();
          closed?.dispose();
          renamed?.dispose();
        }
      },
    };
  },

  consumeTreeViewSorting(service, delivery) {
    return this.sorting?.add(service, delivery) ?? new Disposable();
  },

  consumeLauncher(service, delivery) {
    return this.launcherSelection?.add(service, delivery) ?? new Disposable();
  },

  get openExternalService() {
    return this.externalSelection?.current ?? null;
  },

  consumeOpenExternal(service, delivery) {
    return this.externalSelection?.add(service, delivery) ?? new Disposable();
  },

  provideContextHelp() {
    const lifetime = this.lifetime.signal;
    const grammarScopes = ["text.tex.latex", "text.tex.latex.beamer", "text.tex.latex.memoir"];
    return {
      name: "LaTeX equation",
      packageName: "latex-tools",
      grammarScopes,
      getHelp(editor, position, { signal } = {}) {
        if (
          lifetime.aborted ||
          signal?.aborted ||
          editor.isDestroyed() ||
          !grammarScopes.includes(editor.getGrammar().scopeName) ||
          !lumine.config.get("latex-tools.previewEquations")
        )
          return null;
        const request = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
        return require("./equation-help").getHelp(editor, position, request);
      },
    };
  },

  provideSynctex() {
    const owner = this.subscriptions;
    const current = () => owner && !owner.disposed && this.subscriptions === owner;
    return {
      syncToPdf: (...args) => (current() ? this.syncToPdf(...args) : Promise.resolve(null)),
      syncToSource: (...args) => (current() ? this.syncToSource(...args) : Promise.resolve(null)),
    };
  },

  providePdfBuildProvider() {
    const owner = this.subscriptions;
    const events = this.pdfBuildEvents;
    const current = () => owner && !owner.disposed && this.subscriptions === owner;
    const outputAliases = new Map();
    const outputIdentity = (filePath) => {
      const directory = path.dirname(filePath);
      const physical = outputAliases.get(normalizePathForTex(directory)) ?? directory;
      return normalizePathForTex(path.join(physical, path.basename(filePath)));
    };
    const sourceValid = (filePath) =>
      typeof filePath === "string" &&
      path.isAbsolute(filePath) &&
      !filePath.includes("\0") &&
      isTexPath(filePath);
    const canBuild = (filePath) =>
      Boolean(
        current() &&
        this.buildService &&
        sourceValid(filePath) &&
        !this.isJobActive(this.buildService.getJob({ providerId: "latex-tools", filePath })),
      );
    const canToggleCompileOnSave = (sourcePath) =>
      Boolean(current() && this.buildService && sourceValid(sourcePath));
    const isCompileOnSaveEnabled = (sourcePath) =>
      canToggleCompileOnSave(sourcePath) &&
      this.isCompileOnSaveEnabledForFile(sourcePath, sourcePath);
    const isBuilding = (pdfPath) => {
      if (!current() || typeof pdfPath !== "string" || !this.buildService) return false;
      const identity = outputIdentity(pdfPath);
      return this.buildService
        .getJobs({ providerId: "latex-tools", activeOnly: true })
        .some((job) =>
          job.artifacts.some(
            (artifact) =>
              artifact.kind === "pdf" &&
              (outputIdentity(artifact.path) === identity ||
                (job.exclusiveOutputPath &&
                  normalizePathForTex(job.exclusiveOutputPath + ".pdf") === identity)),
          ),
        );
    };
    return {
      id: "latex-tools",
      name: "LaTeX",
      resolveSource: async (pdfPath, { signal, sourcePath } = {}) => {
        if (!current()) return null;
        signal?.throwIfAborted();
        if (
          typeof pdfPath !== "string" ||
          !path.isAbsolute(pdfPath) ||
          pdfPath.includes("\0") ||
          !/\.pdf$/i.test(pdfPath)
        )
          return null;
        const backend = this.buildService;
        const cached = backend?.getArtifactTarget(pdfPath) ?? null;
        const lookup = () => backend?.findArtifactTarget?.(pdfPath, { signal });
        const association = cached ?? (await lookup()) ?? null;
        signal?.throwIfAborted();
        const valid = () => {
          if (!current() || this.buildService !== backend) return false;
          const latest = backend?.getArtifactTarget(pdfPath) ?? null;
          return latest?.providerId === cached?.providerId && latest?.filePath === cached?.filePath;
        };
        if (!valid()) return null;
        const directory = path.dirname(pdfPath);
        const key = normalizePathForTex(directory);
        const physical = normalizePathForTex(
          await require("node:fs/promises")
            .realpath(directory)
            .catch(() => directory),
        );
        signal?.throwIfAborted();
        if (!valid()) return null;
        if ((outputAliases.get(key) ?? key) !== physical) {
          if (physical === key) outputAliases.delete(key);
          else outputAliases.set(key, physical);
          events.emit("builds");
        }
        const existingRoot = async (candidate, { resolved = false } = {}) => {
          if (!sourceValid(candidate) || !valid()) return null;
          signal?.throwIfAborted();
          try {
            if (!(await require("node:fs/promises").stat(candidate)).isFile()) return null;
          } catch (error) {
            if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
            signal?.throwIfAborted();
            return null;
          }
          signal?.throwIfAborted();
          if (!valid()) return null;
          const root = resolved ? candidate : await this.getRootFilePathAsync(candidate, signal);
          if (!root || !valid()) return null;
          if (normalizePathForTex(root) !== normalizePathForTex(candidate)) {
            try {
              if (!(await require("node:fs/promises").stat(root)).isFile()) return null;
            } catch (error) {
              if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
              signal?.throwIfAborted();
              return null;
            }
          }
          signal?.throwIfAborted();
          return valid() && sourceValid(root) ? root : null;
        };
        if (association) {
          if (association.providerId !== "latex-tools") {
            this.pdfTargets.set(normalizePathForTex(pdfPath), association);
            return null;
          }
          const root = await existingRoot(association.filePath, { resolved: true });
          const latest = cached ?? (await lookup());
          if (
            !root ||
            !valid() ||
            latest?.filePath !== association.filePath ||
            latest?.providerId !== association.providerId
          )
            return null;
          this.pdfTargets.set(normalizePathForTex(pdfPath), { ...association, filePath: root });
          return root;
        }
        this.pdfTargets.delete(normalizePathForTex(pdfPath));
        for (const candidate of [sourcePath, pdfPath.replace(/\.pdf$/i, ".tex")]) {
          const root = await existingRoot(candidate);
          signal?.throwIfAborted();
          if (!valid()) return null;
          if (
            root &&
            normalizePathForTex(root.replace(/\.tex$/i, ".pdf")) === normalizePathForTex(pdfPath)
          )
            return root;
        }
        return null;
      },
      canBuild,
      build: (sourcePath) => (canBuild(sourcePath) ? this.runCompilation(sourcePath) : null),
      canToggleCompileOnSave,
      isCompileOnSaveEnabled,
      toggleCompileOnSave: (sourcePath) =>
        canToggleCompileOnSave(sourcePath)
          ? this.setCompileOnSaveForFile(
              sourcePath,
              !isCompileOnSaveEnabled(sourcePath),
              sourcePath,
            )
          : false,
      isBuilding,
      observeBuilding: (pdfPath, callback) => {
        if (!current()) return new Disposable();
        let backend;
        let subscription;
        let last;
        const publish = (active) => {
          if (last === active) return;
          last = active;
          callback(active);
        };
        const attach = () => {
          const next = this.buildService;
          if (backend !== next) {
            subscription?.dispose();
            backend = next;
            subscription = next?.observeArtifactActivity?.(pdfPath, (active) => {
              if (current() && this.buildService === next) publish(active);
            });
          }
          if (!subscription) publish(isBuilding(pdfPath));
        };
        const changes = events.on("builds", attach);
        attach();
        return new Disposable(() => {
          changes.dispose();
          subscription?.dispose();
        });
      },
      onDidChangeBuilds: (callback) =>
        current() ? events.on("builds", callback) : new Disposable(),
      onDidChangeSources: (callback) =>
        current() ? events.on("sources", callback) : new Disposable(),
    };
  },

  consumeTasks(service) {
    const owner = this.subscriptions;
    const events = this.pdfBuildEvents;
    const edges = this.buildEdges;
    if (!owner || owner.disposed || !edges) return new Disposable();
    let record = edges.get(service);
    if (!record) {
      record = { refs: 0, subscriptions: new CompositeDisposable() };
      edges.set(service, record);
      const context = { owner, service, record };
      const lifetime = new AbortController();
      record.subscriptions.add(new Disposable(() => lifetime.abort()));
      const provider = {
        id: "latex-tools",
        name: "LaTeX",
        supports: (filePath) => isTexPath(filePath),
        resolve: (filePath) => this.getRootFilePath(filePath) || filePath,
        resolveAsync: (filePath, signal) =>
          this.getRootFilePathAsync(
            filePath,
            signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal,
            { automatic: true },
          ),
        getExclusiveOutput: (filePath) => filePath.slice(0, -4),
        getOutputLocks: (filePath, signal) =>
          require("./latex-target").outputLocksFor(filePath, signal),
        getCommandOutputLocks: (plan, signal) =>
          require("./latex-target").commandOutputLocks(plan, signal),
        describeExecution: ({ filePath, reason }, signal) => {
          const editor = reason === "manual" ? this.editorForPath(filePath) : null;
          const sourceText = editor?.getFileState() === "modified" ? editor.getText() : undefined;
          return require("./latex-target").describeExecution(filePath, signal, sourceText);
        },
        prepare: async ({ filePath, reason, execution }, signal) => {
          signal.throwIfAborted();
          if (reason === "manual") {
            const editor = this.editorForPath(filePath);
            if (editor && editor.getFileState() !== "unmodified") await editor.save();
            signal.throwIfAborted();
          }
          const { describeExecution, snapshotDiagnostics } = require("./latex-target");
          const plan = execution ?? (await describeExecution(filePath, signal));
          const known = this.outputLayouts.get(normalizePathForTex(filePath));
          return {
            ...plan,
            diagnosticSnapshot: snapshotDiagnostics(
              filePath,
              this.getDiagnosticPaths(filePath),
              plan.redirectedOutput ? (known?.logPath ?? null) : undefined,
            ),
          };
        },
        collectResult: (result, signal) => this.collectBuildResult(result, signal, context),
        getDiagnosticPaths: (filePath) => this.getDiagnosticPaths(filePath),
      };
      try {
        record.subscriptions.add(service.registerProvider(provider));
        const current = () =>
          this.subscriptions === owner &&
          !owner.disposed &&
          edges.get(service) === record &&
          this.buildService === service;
        const update = (job) => {
          if (job.providerId !== "latex-tools" || !current()) return;
          lumine.commands.invalidateAvailability();
          events.emit("builds");
        };
        record.subscriptions.add(
          service.onDidChangeJob(update),
          service.onDidChangeArtifactTargets(({ artifactPath }) => {
            if (!current()) return;
            this.pdfTargets.delete(normalizePathForTex(artifactPath));
            events.emit("sources", { pdfPath: artifactPath });
          }),
          service.onDidChangeObserved(({ providerId }) => {
            if (providerId !== "latex-tools" || !current()) return;
            this.refreshObservedFiles();
            events.emit("builds");
          }),
        );
      } catch (error) {
        edges.delete(service);
        record.subscriptions.dispose();
        throw error;
      }
    }
    record.refs++;
    this.buildService = service;
    const lease = new Disposable(() => {
      owner.remove(lease);
      if (--record.refs === 0) {
        edges.delete(service);
        record.subscriptions.dispose();
      }
      if (this.buildEdges !== edges || owner.disposed) return;
      this.buildService = [...edges.keys()].at(-1) ?? null;
      this.refreshObservedFiles();
      events.emit("sources", {});
      events.emit("builds");
    });
    owner.add(lease);
    this.refreshObservedFiles();
    events.emit("sources", {});
    events.emit("builds");
    return lease;
  },

  async collectBuildResult(result, signal, context) {
    signal.throwIfAborted();
    const { filePath } = result;
    const { defaultLayoutFor, verifiedLayoutFor } = require("./output-layout");
    const redirected = result.plan?.redirectedOutput;
    const layout = redirected
      ? verifiedLayoutFor(filePath, result.plan, result.stdoutPrefix || result.stdout)
      : defaultLayoutFor(filePath);
    const passed = result.code === 0 && !result.error && !result.signal;
    let artifacts = result.plan?.artifacts ?? [
      { path: filePath.replace(/\.tex$/i, ".pdf"), kind: "pdf", sourcePath: filePath },
    ];
    if (redirected) {
      const pdf =
        passed && layout?.pdfPath
          ? await require("node:fs/promises")
              .stat(layout.pdfPath)
              .catch(() => null)
          : null;
      signal.throwIfAborted();
      const pdfPath = pdf?.isFile() && pdf.size > 0 ? layout.pdfPath : null;
      artifacts = pdfPath ? [{ path: pdfPath, kind: "pdf", sourcePath: filePath }] : [];
      this.outputLayouts.set(normalizePathForTex(filePath), layout && { ...layout, pdfPath });
    } else {
      this.outputLayouts.delete(normalizePathForTex(filePath));
    }
    const diagnostics = require("./latex-target").diagnosticsFor(
      filePath,
      result,
      layout?.logPath ?? null,
    );
    // A successful cleanup can remove the recorder. Keep its source metadata
    // for diagnostic validity checks after auxiliary files are removed.
    const dependencies = getOperationRuntime().getDiagnosticPaths.call(
      this,
      filePath,
      layout?.recorderPaths ?? [],
    );
    signal.throwIfAborted();
    const source = require("./latex-target").sourceFingerprint(filePath);
    const key = normalizePathForTex(filePath);
    if (source && source === result.plan?.diagnosticSnapshot?.sourceFingerprint)
      this.diagnosticPathCache.set(key, { source, dependencies });
    else this.diagnosticPathCache.delete(key);
    if (passed && layout && lumine.config.get("latex-tools.cleanAuxFiles")) {
      try {
        const { failedFiles } = require("./auxiliary-files").cleanAuxiliaries(
          filePath,
          lumine.config.get("latex-tools.cleanExtensions") || [],
          { afterBuild: true, layout },
        );
        if (failedFiles.length)
          diagnostics.push(
            this.cleanupDiagnostic(
              filePath,
              `Failed to remove auxiliary files: ${failedFiles.join(", ")}`,
            ),
          );
        for (const diagnostic of diagnostics) {
          if (diagnostic.reference && !require("node:fs").existsSync(diagnostic.reference.file))
            delete diagnostic.reference;
        }
      } catch (error) {
        diagnostics.push(
          this.cleanupDiagnostic(filePath, `Failed to clean auxiliary files: ${error.message}`),
        );
      }
    }
    const action = await this.collectPdfAction(result, artifacts, signal, context);
    return { diagnostics, artifacts, actions: action ? [action] : [] };
  },

  async collectPdfAction(result, artifacts, signal, { owner, service, record }) {
    if (
      result.code !== 0 ||
      result.error ||
      result.signal ||
      result.failed ||
      result.job?.resultFailed
    )
      return null;
    const sourcePath = result.filePath;
    const expectedJob = result.job;
    const current = () =>
      owner &&
      !owner.disposed &&
      this.subscriptions === owner &&
      this.buildEdges?.get(service) === record &&
      record.refs > 0;
    if (!current() || !service) return null;
    const fs = require("node:fs/promises");
    for (const artifact of artifacts) {
      if (artifact.kind !== "pdf" || typeof artifact.path !== "string") continue;
      const pdfPath = path.resolve(result.plan?.cwd || path.dirname(sourcePath), artifact.path);
      const stat = await fs.stat(pdfPath).catch(() => null);
      signal.throwIfAborted();
      if (!current()) return null;
      if (!stat?.isFile() || stat.size === 0) continue;
      return {
        id: "open-pdf",
        label: "Open PDF",
        description: `Open ${path.basename(pdfPath)} in the editor.`,
        run: async (job, actionSignal) => {
          if (!current() || job !== expectedJob || job.state !== "passed" || actionSignal.aborted)
            return false;
          let available;
          try {
            available = await fs.stat(pdfPath);
          } catch (error) {
            actionSignal.throwIfAborted();
            if (!current()) return false;
            throw new Error(`Unable to read compiled PDF ${pdfPath}: ${error.message}`, {
              cause: error,
            });
          }
          actionSignal.throwIfAborted();
          if (!current()) return false;
          if (!available.isFile() || available.size === 0)
            throw new Error(`Compiled PDF is unavailable or empty: ${pdfPath}`);
          actionSignal.throwIfAborted();
          let opened;
          try {
            opened = await this._openPdfArtifact(
              pdfPath,
              { signal: actionSignal },
              sourcePath,
              service,
            );
          } catch (error) {
            actionSignal.throwIfAborted();
            if (!current() || error.name === "AbortError") return false;
            throw new Error(`Unable to open compiled PDF ${pdfPath}: ${error.message}`, {
              cause: error,
            });
          }
          actionSignal.throwIfAborted();
          if (!current()) return false;
          if (!opened) throw new Error(`Unable to open compiled PDF: ${pdfPath}`);
          return true;
        },
      };
    }
    return null;
  },

  cleanupDiagnostic(filePath, excerpt) {
    return {
      severity: "warning",
      excerpt,
      location: {
        file: filePath,
        position: [
          [0, 0],
          [0, 1],
        ],
      },
    };
  },

  getDiagnosticPaths(filePath) {
    const key = normalizePathForTex(filePath);
    const recorderPaths = this.outputLayouts.has(key)
      ? (this.outputLayouts.get(key)?.recorderPaths ?? [])
      : [filePath.replace(/\.tex$/i, ".fls")];
    const fresh = getOperationRuntime().getDiagnosticPaths.call(this, filePath, recorderPaths);
    if (recorderPaths.some((file) => require("node:fs").existsSync(file))) return fresh;
    const cached = this.diagnosticPathCache.get(key);
    if (!cached) return fresh;
    if (cached.source !== require("./latex-target").sourceFingerprint(filePath)) {
      this.diagnosticPathCache.delete(key);
      return fresh;
    }
    return [...new Set([...fresh, ...cached.dependencies])];
  },

  isJobActive(job) {
    return Boolean(job && ["preparing", "running", "collecting"].includes(job.state));
  },

  getActiveBuilds() {
    return this.buildService?.getJobs({ providerId: "latex-tools", activeOnly: true }) ?? [];
  },

  getBuildState(filePath) {
    const job = this.buildService?.getJob({ providerId: "latex-tools", filePath });
    const status = !job
      ? "idle"
      : this.isJobActive(job)
        ? "building"
        : job.state === "passed"
          ? "success"
          : job.state === "failed"
            ? "error"
            : "idle";
    return {
      status,
      message: job ? `${path.basename(filePath)}: ${job.state}` : "LaTeX",
      startTime: job?.startedAt ?? null,
      elapsedTime: job?.elapsedTime ?? null,
    };
  },

  checkBuildStatus(filePath) {
    const rootPath = this.commandRoots.get(filePath) ?? filePath;
    return this.isJobActive(
      this.buildService?.getJob({ providerId: "latex-tools", filePath: rootPath }),
    );
  },

  waitForBuildAndOpen(filePath, pdfPath, openExternal = false) {
    const service = this.buildService;
    if (!service) return;
    const pendingOpens = this.pendingPdfOpens;
    const key = normalizePathForTex(path.resolve(filePath));
    const existing = pendingOpens.get(key);
    if (existing?.service === service) {
      existing.pdfPath = pdfPath;
      existing.openExternal = openExternal;
      return;
    }
    existing?.dispose();
    const notification = lumine.notifications.addInfo("Waiting for compilation to finish...", {
      description: "The PDF will open automatically when the build completes.",
      persistent: true,
    });
    const owner = this.subscriptions;
    const target = { providerId: "latex-tools", filePath };
    const serviceSubscriptions = this.buildEdges.get(service)?.subscriptions;
    const current = () =>
      !owner.disposed && this.subscriptions === owner && this.buildService === service;
    const pending = {
      service,
      pdfPath,
      openExternal,
      timeout: null,
      dispose: () => {
        if (pendingOpens.get(key) !== pending) return;
        pendingOpens.delete(key);
        subscription.dispose();
        serviceSubscriptions?.remove(lease);
        notification.dismiss();
        clearTimeout(pending.timeout);
      },
    };
    const lease = new Disposable(() => pending.dispose());
    const subscription = service.onDidFinishJob((job) => {
      if (
        job.providerId !== target.providerId ||
        normalizePathForTex(path.resolve(job.filePath)) !== key
      )
        return;
      if (!current()) return pending.dispose();
      if (service.getJob(target) !== job) return;
      if (job.state !== "passed") {
        pending.dispose();
        return;
      }
      clearTimeout(pending.timeout);
      pending.timeout = setTimeout(() => {
        pending.timeout = null;
        if (!current()) return pending.dispose();
        if (service.getJob(target) !== job) return;
        const outputPath =
          job.artifacts?.find(({ kind }) => kind === "pdf")?.path ||
          (!job.plan?.redirectedOutput && pending.pdfPath);
        pending.dispose();
        if (!outputPath || !current()) return;
        if (pending.openExternal) this._openPdfExternalDirect(outputPath);
        else this._openPdfDirect(outputPath, {}, job.filePath);
      }, 100);
    });
    pendingOpens.set(key, pending);
    serviceSubscriptions?.add(lease);
  },

  clearPendingPdfOpens() {
    for (const pending of this.pendingPdfOpens?.values() || []) {
      pending.dispose();
    }
  },

  _openPdfDirect(pdfPath, options = {}, filePath) {
    return this._openPdfArtifact(pdfPath, options, filePath).catch((error) => {
      lumine.notifications.addError("Failed to open PDF", {
        detail: error.message,
        persistent: true,
      });
    });
  },

  _openPdfArtifact(pdfPath, options = {}, filePath, service = this.buildService) {
    options.signal?.throwIfAborted();
    if (filePath) service?.associateArtifact({ providerId: "latex-tools", filePath }, pdfPath);
    options.signal?.throwIfAborted();
    return lumine.workspace.open(pdfPath, { searchAllPanes: true, ...options });
  },

  _openPdfExternalDirect(pdfPath) {
    if (!this.openExternalService) {
      lumine.notifications.addWarning("open-external service not available", {
        detail: "Please install the open-external package",
        persistent: true,
      });
      return;
    }

    return this.openExternalService.openExternal(pdfPath).catch((error) => {
      lumine.notifications.addError("Failed to open PDF externally", {
        detail: error ? error.message || error : "Unknown error",
        persistent: true,
      });
    });
  },

  async openPdf(event, external = false) {
    const { filePath, resolveRoot, artifactPath } = this.beginDocumentCommand(event);
    if (!filePath) return;

    if (!isTexPath(filePath)) {
      lumine.notifications.addWarning("Not a LaTeX file");
      return;
    }

    const rootPath = await resolveRoot();
    if (!rootPath) return;
    const pdfPath = artifactPath || this.pdfPathForRoot(rootPath);

    // Check if build is in progress
    if (this.checkBuildStatus(rootPath)) {
      this.waitForBuildAndOpen(rootPath, pdfPath, external);
      return;
    }

    // Check if PDF exists
    const fs = require("fs");
    if (!fs.existsSync(pdfPath)) {
      lumine.notifications.addWarning("PDF file not found", {
        detail: pdfPath
          ? `Expected file: ${pdfPath}\n\nPlease compile the LaTeX file first.`
          : "Compile the LaTeX document to produce a PDF.",
        persistent: true,
      });
      return;
    }

    // Open the PDF file
    return external
      ? this._openPdfExternalDirect(pdfPath)
      : this._openPdfDirect(pdfPath, {}, rootPath);
  },

  openPdfExternal(event) {
    return this.openPdf(event, true);
  },

  cleanLinter(filePath) {
    this.buildService?.clearMessages({ providerId: "latex-tools", filePath });
  },

  openLatexmkrc() {
    const { getLatexmkrcPath, createLatexmkrc } = require("./utils");
    const latexmkrcPath = getLatexmkrcPath();
    const result = createLatexmkrc(latexmkrcPath);

    if (!result.success) {
      lumine.notifications.addError("Failed to create latexmkrc", {
        detail: result.error,
        persistent: true,
      });
      return;
    }

    // Open the file in the editor
    lumine.workspace
      .open(latexmkrcPath)
      .then(() => {
        if (lumine.config.get("latex-tools.debug")) {
          console.log(`[LaTeX Tools] Opened latexmkrc: ${latexmkrcPath}`);
        }
      })
      .catch((error) => {
        lumine.notifications.addError("Failed to open latexmkrc", {
          detail: error.message,
          persistent: true,
        });
      });
  },

  showObservedFiles() {
    return this._ensureObservedFilesList?.().show();
  },

  refreshObservedFiles() {
    lumine.commands.invalidateAvailability();
    this.observedFilesList?.update();
  },

  clearCompileOnSaveFiles() {
    if (!this.getCompileOnSaveFiles().length) return false;
    this.buildService?.clearObserved({ providerId: "latex-tools" });
    return true;
  },

  async clean(event, options) {
    const { filePath, resolveRoot } = this.beginDocumentCommand(event);
    if (!filePath) return;

    if (!isTexPath(filePath)) {
      lumine.notifications.addWarning("Not a LaTeX file");
      return;
    }

    const root = await resolveRoot();
    if (root) return this.cleanDocument(root, options);
  },

  async cleanDocument(rootPath, { stop = false } = {}) {
    const owner = this.subscriptions;
    const service = this.buildService;
    const subscriptions = this.buildEdges.get(service)?.subscriptions;
    if (!subscriptions || subscriptions.disposed || typeof service.withOutputLocks !== "function")
      return;
    const controller = new AbortController();
    const { signal } = controller;
    const lease = new Disposable(() => controller.abort());
    const current = () =>
      !signal.aborted &&
      !owner.disposed &&
      this.subscriptions === owner &&
      this.buildService === service;
    const target = { providerId: "latex-tools", filePath: rootPath };
    const job = stop ? service.getJob(target) : null;
    const canClean = () =>
      current() &&
      (!stop ||
        (!job?.terminationError && !this.isJobActive(job) && service.getJob(target) === job));
    subscriptions.add(lease);
    try {
      if (this.isJobActive(job)) {
        job.stop();
        await job.completion;
      }
      const key = normalizePathForTex(rootPath);
      while (canClean()) {
        const layout = this.outputLayouts.get(key);
        const paths = await require("./latex-target").outputLocksFor(rootPath, signal);
        if (layout) paths.push(layout.auxDirectory, layout.outputDirectory);
        if (!canClean()) return;
        const layoutChanged = await service.withOutputLocks(
          paths,
          () => {
            if (!canClean()) return false;
            if (layout !== this.outputLayouts.get(key)) return true;
            this.cleanFile(rootPath);
            return false;
          },
          { signal },
        );
        if (!layoutChanged) return;
      }
    } catch (error) {
      if (current()) {
        lumine.notifications.addError("Failed to clean LaTeX auxiliary files", {
          detail: error.message,
          persistent: true,
        });
      }
    } finally {
      subscriptions.remove(lease);
    }
  },

  cleanFile(filePath) {
    return getOperationRuntime().cleanFile.call(this, filePath);
  },

  async interrupt(event) {
    const { filePath, resolveRoot } = this.beginDocumentCommand(event);
    if (!isTexPath(filePath)) return false;
    const root = await resolveRoot();
    return root ? this.interruptFile(filePath, root) : false;
  },

  interruptAll() {
    return this.buildService?.stopAll({ providerId: "latex-tools" }) ?? 0;
  },

  async toggleCompileOnSave(event) {
    const { editor, filePath, resolveRoot } = this.beginDocumentCommand(event);
    if (!editor && !filePath) return;
    clearPendingPreview(editor);
    if (!filePath) {
      lumine.notifications.addWarning("File not saved");
      return;
    }
    if (!isTexPath(filePath)) {
      lumine.notifications.addWarning("Not a LaTeX file");
      return;
    }

    const fileName = path.basename(filePath);
    const rootPath = await resolveRoot();
    if (!rootPath) return;
    const enabled = this.isCompileOnSaveEnabledForFile(filePath, rootPath);

    if (enabled) {
      const changed = this.setCompileOnSaveForFile(filePath, false, rootPath);
      if (!changed) {
        return;
      }
      if (lumine.config.get("latex-tools.debug")) {
        console.log(`[LaTeX Tools] Compile on save disabled for ${fileName}`);
      }
    } else {
      const changed = this.setCompileOnSaveForFile(filePath, true, rootPath);
      if (!changed) {
        lumine.notifications.addWarning("Failed to enable compile on save", {
          detail: `Could not observe ${filePath}`,
          persistent: true,
        });
        return;
      }
      if (lumine.config.get("latex-tools.debug")) {
        console.log(`[LaTeX Tools] Compile on save enabled for ${fileName}`);
      }
    }
  },

  disableCompileOnSave(editorId) {
    const editor = lumine.workspace.getTextEditorForId(editorId);
    if (editor) {
      this.setCompileOnSaveForFile(editor.getPath(), false);
    }
  },

  isCompileOnSaveEnabled(editor) {
    if (!editor) return false;
    return this.isCompileOnSaveEnabledForFile(editor.getPath());
  },

  // Commands retain their source/PDF document across asynchronous operations.

  async compile(event) {
    const {
      editor,
      filePath,
      context,
      resolveRoot,
      current: commandCurrent,
    } = this.beginDocumentCommand(event);
    if (!isTexPath(filePath)) return;
    clearPendingPreview(editor);
    const sourceEditor = editor ?? this.editorForPath(filePath, context);
    const sourceBuffer = sourceEditor?.getBuffer?.();
    const sourcePath = sourceEditor?.getPath();
    const current = () =>
      commandCurrent() &&
      !sourceEditor?.isDestroyed() &&
      sourceEditor?.getBuffer?.() === sourceBuffer &&
      sourceEditor?.getPath() === sourcePath;
    if (sourceEditor && sourceEditor.getFileState() !== "unmodified") await sourceEditor.save();
    if (!current()) return;
    const rootPath = await resolveRoot(sourceEditor);
    if (!rootPath || !current()) return;
    if (this.checkBuildStatus(rootPath)) {
      lumine.notifications.addWarning("Build already in progress", {
        detail: `${path.basename(rootPath)} is currently being compiled.`,
        persistent: true,
      });
      return;
    }
    const rootEditor =
      normalizePathForTex(rootPath) === normalizePathForTex(filePath)
        ? sourceEditor
        : this.editorForPath(rootPath, context);
    const rootEditorPath = rootEditor?.getPath();
    const rootBuffer = rootEditor?.getBuffer?.();
    if (rootEditor && rootEditor !== sourceEditor && rootEditor.getFileState() !== "unmodified")
      await rootEditor.save();
    if (
      !current() ||
      rootEditor?.isDestroyed() ||
      rootEditor?.getPath() !== rootEditorPath ||
      rootEditor?.getBuffer?.() !== rootBuffer ||
      this.checkBuildStatus(rootPath)
    )
      return;
    this.runCompilation(rootPath);
  },

  async openDocumentPair(event) {
    const { context, filePath, pdf, resolveRoot } = this.beginDocumentCommand(event);
    if (!isTexPath(filePath)) return;
    const fs = require("fs");
    const rootPath = pdf ? filePath : await resolveRoot();
    if (!rootPath) return;
    const target = pdf ? filePath : this.pdfPathForRoot(rootPath);
    if (!fs.existsSync(target)) {
      lumine.notifications.addWarning(pdf ? "TeX file not found" : "PDF file not found", {
        detail: target
          ? `Expected file: ${target}`
          : "Compile the LaTeX document to produce a PDF.",
        persistent: true,
      });
      return;
    }
    const options = { split: pdf ? "left" : "right" };
    if (context?.documentPane) {
      options.pane = context.documentPane;
      options.searchAllPanes = "window";
    }
    if (pdf) return lumine.workspace.open(target, { searchAllPanes: true, ...options });
    return this._openPdfDirect(target, options, rootPath);
  },

  killAndClean(event) {
    return this.clean(event, { stop: true });
  },

  runCompilation(filePath) {
    if (!this.subscriptions || this.subscriptions.disposed) return null;
    return (
      this.buildService?.run({
        providerId: "latex-tools",
        filePath,
        reason: "manual",
        resolved: true,
      }) ?? null
    );
  },

  interruptFile(filePath, knownRoot) {
    const rootPath = knownRoot || this.getRootFilePath(filePath) || filePath;
    return this.buildService?.stop({ providerId: "latex-tools", filePath: rootPath }) ?? false;
  },

  getLogMessages(filePath = null) {
    return (
      this.buildService?.getMessages({
        providerId: "latex-tools",
        ...(filePath ? { filePath } : {}),
      }) ?? []
    );
  },

  async openPdfForFile(filePath) {
    if (!filePath || !isTexPath(filePath)) {
      return false;
    }

    const rootPath = await this.getRootFilePathAsync(filePath);
    if (!rootPath) return false;
    const pdfPath = this.pdfPathForRoot(rootPath);
    const fs = require("fs");

    if (!fs.existsSync(pdfPath)) {
      return false;
    }

    try {
      this.buildService?.associateArtifact(
        { providerId: "latex-tools", filePath: rootPath },
        pdfPath,
      );
      await lumine.workspace.open(pdfPath, { searchAllPanes: true });
      return true;
    } catch (error) {
      if (lumine.config.get("latex-tools.debug")) {
        console.error("[LaTeX Tools] Failed to open PDF:", error);
      }
      return false;
    }
  },

  /**
   * Open PDF externally for a file (API method)
   * @param {string} filePath - Path to the .tex file
   * @returns {Promise<boolean>} True if successful
   */
  async openPdfExternalForFile(filePath) {
    if (!filePath || !isTexPath(filePath)) {
      return false;
    }

    if (!this.openExternalService) {
      return false;
    }

    const rootPath = await this.getRootFilePathAsync(filePath);
    if (!rootPath || !this.openExternalService) return false;
    const pdfPath = this.pdfPathForRoot(rootPath);
    const fs = require("fs");

    if (!fs.existsSync(pdfPath)) {
      return false;
    }

    try {
      await this.openExternalService.openExternal(pdfPath);
      return true;
    } catch (error) {
      if (lumine.config.get("latex-tools.debug")) {
        console.error("[LaTeX Tools] Failed to open PDF externally:", error);
      }
      return false;
    }
  },

  isCompileOnSaveEnabledForFile(filePath, rootPath) {
    if (!isTexPath(filePath)) return false;
    const key = normalizePathForTex(
      path.resolve(rootPath ?? this.commandRoots.get(filePath) ?? filePath),
    );
    return this.getCompileOnSaveFiles().some(
      (observed) => normalizePathForTex(path.resolve(observed)) === key,
    );
  },

  setCompileOnSaveForFile(filePath, enabled, knownRoot) {
    if (!isTexPath(filePath)) return false;
    const rootPath =
      knownRoot ||
      (!enabled &&
        this.getCompileOnSaveFiles().find(
          (observed) => normalizePathForTex(observed) === normalizePathForTex(filePath),
        )) ||
      this.getRootFilePath(filePath) ||
      filePath;
    return (
      this.buildService?.setObserved(
        { providerId: "latex-tools", filePath: rootPath, ...(enabled && { resolved: true }) },
        enabled,
      ) ?? false
    );
  },

  setCompileOnSaveForEditor(editor, enabled) {
    return editor ? this.setCompileOnSaveForFile(editor.getPath(), enabled) : false;
  },

  getCompileOnSaveFiles() {
    return (this.buildService?.getObserved({ providerId: "latex-tools" }) ?? []).map(
      (entry) => entry.filePath,
    );
  },

  rememberCommandRoot(filePath, root) {
    const previous = this.commandRoots.get(filePath) ?? filePath;
    this.commandRoots.set(filePath, root);
    if (previous !== root) this.pdfBuildEvents.emit("root", filePath);
  },

  getRootFilePath(filePath) {
    let root = this.resolveTexRoot(filePath);
    if (root) {
      try {
        root = require("node:fs").realpathSync.native(root);
      } catch (error) {
        if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
      }
    }
    if (root && this.commandRoots) this.rememberCommandRoot(filePath, root);
    return root;
  },

  async getRootFilePathAsync(filePath, signal, { automatic = false } = {}) {
    if (!isTexPath(filePath)) return null;
    const lifetime = this.discovery.signal;
    signal = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
    let root = await waitForResult(
      getOperationRuntime().resolveTexRootAsync(
        filePath,
        signal,
        automatic ? (this.commandRoots.get(filePath) ?? filePath) : null,
      ),
      signal,
    );
    if (!root || signal.aborted) return null;
    try {
      root = await waitForResult(require("node:fs/promises").realpath(root), signal);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
      if (root !== filePath) return null;
    }
    if (signal.aborted) return null;
    this.rememberCommandRoot(filePath, root);
    return root;
  },

  /**
   * Get the root PDF path for a .tex file.
   * @param {string} filePath - Path to a .tex file
   * @returns {string|null} Root PDF path, or null if invalid
   */
  getPdfPathForFile(filePath) {
    const rootPath = this.getRootFilePath(filePath);
    return this.pdfPathForRoot(rootPath);
  },

  pdfPathForRoot(rootPath) {
    if (!rootPath) return null;
    const key = normalizePathForTex(rootPath);
    if (this.outputLayouts.has(key)) return this.outputLayouts.get(key)?.pdfPath ?? null;
    return rootPath.replace(/\.tex$/i, ".pdf");
  },

  /**
   * Resolve the root .tex file for a source file.
   * @param {string} filePath - Path to a .tex file
   * @returns {string|null} Root .tex file path, or null if invalid
   */
  resolveTexRoot(filePath) {
    if (!filePath || !isTexPath(filePath)) return null;
    return getOperationRuntime().resolveTexRoot.call(this, filePath);
  },

  /**
   * Find likely root documents that include a source file.
   * @param {string} filePath - Path to a .tex file
   * @returns {Array<string>} Candidate root .tex paths
   */
  findRootCandidatesForFile(filePath) {
    return getOperationRuntime().findRootCandidatesForFile.call(this, filePath);
  },

  syncTexSignal(signal) {
    const lifetime = this.lifetime?.signal;
    return lifetime && signal && lifetime !== signal
      ? AbortSignal.any([lifetime, signal])
      : (lifetime ?? signal);
  },

  /**
   * Forward SyncTeX: source to PDF (API method)
   * @param {string} texPath - Path to the .tex file
   * @param {number} line - Line number (1-based)
   * @param {number} column - Column number (0-based)
   * @param {{signal?: AbortSignal}} [options] - Cancellation of the helper process.
   * @returns {Promise<Object|null>} PDF location or null
   */
  async syncToPdf(texPath, line, column = 0, { signal } = {}) {
    signal = this.syncTexSignal(signal);
    if (signal?.aborted) return null;
    return getOperationRuntime().syncToPdf.call(this, texPath, line, column, { signal });
  },

  /**
   * Backward SyncTeX: PDF to source (API method)
   * @param {string} pdfPath - Path to the .pdf file
   * @param {number} page - Page number (1-based)
   * @param {number} x - X coordinate
   * @param {number} y - Y coordinate
   * @param {{signal?: AbortSignal}} [options] - Cancellation of the helper and source lookup.
   * @returns {Promise<Object|null>} Source location or null
   */
  async syncToSource(pdfPath, page, x, y, { signal } = {}) {
    signal = this.syncTexSignal(signal);
    if (signal?.aborted) return null;
    return waitForResult(
      getOperationRuntime().syncToSource.call(this, pdfPath, page, x, y, { signal }),
      signal,
    );
  },

  /**
   * Forward SyncTeX command: jumps from editor cursor to PDF position.
   * Uses syncToPdf() utility, then opens/scrolls the PDF view.
   */
  async synctex(event) {
    const editor = this.commandEditor(event);
    const file = editor?.getPath();
    const lifetime = this.lifetime?.signal;
    if (!isTexPath(file) || !lifetime || lifetime.aborted) return;
    const workspace = lumine.workspace;
    const editorPane = workspace.paneForItem(editor);
    const context =
      event?.context ?? (editorPane ? null : workspace.resolveCommandContext(editor.getElement()));
    const pane = editorPane ?? context?.documentPane;
    const sourceItem = editorPane ? editor : context?.documentItem;
    const container = pane?.getContainer();
    const window = container?.getWindow();
    if (!window || pane.isDestroyed() || pane.getActiveItem() !== sourceItem) return;

    const activePane = container.getActivePane();
    const focus = workspace.capturePaneActivation(activePane);
    const restoreFocus = activePane === pane && workspace.getFocusedWindow() === window;
    const request = new AbortController();
    const signal = AbortSignal.any([lifetime, this.discovery.signal, focus.signal, request.signal]);
    const stop = () => request.abort();
    const requests = this.documentRequests;
    const previous = requests.get(window);
    requests.set(window, request);
    previous?.abort();
    const subscriptions = new CompositeDisposable();
    const activation = {
      signal,
      isCurrent: () =>
        !signal.aborted &&
        requests.get(window) === request &&
        !editor.isDestroyed() &&
        editor.getPath() === file &&
        pane.getContainer() === container &&
        pane.getActiveItem() === sourceItem &&
        focus.isCurrent(),
    };
    try {
      subscriptions.add(editor.onDidDestroy(stop), editor.onDidChangePath(stop));
      if (pane !== activePane) {
        subscriptions.add(
          pane.onWillDestroy(stop),
          pane.onDidChangeWindow(stop),
          pane.onDidChangeActiveItem((item) => {
            if (item !== sourceItem) stop();
          }),
        );
      }
      if (!activation.isCurrent()) return;
      const position = editor.getLastCursor().getBufferPosition();
      const result = await waitForResult(
        this.syncToPdf(file, position.row + 1, position.column + 1, { signal }),
        signal,
      );
      if (!result || !activation.isCurrent()) return;

      const pdfFile = result.pdfPath || file.replace(/\.tex$/i, ".pdf");
      const rootPath = result.rootPath || (await this.getRootFilePathAsync(file, signal));
      if (!rootPath || !activation.isCurrent()) return;
      const viewer = await this._openPdfArtifact(
        pdfFile,
        {
          pane,
          split: "right",
          searchAllPanes: "window",
          reuseSplitSibling: true,
          activatePane: false,
          activateItem: false,
          preservePending: true,
          activation,
          signal,
        },
        rootPath,
      );
      if (!viewer || !activation.isCurrent()) return;

      const destination = workspace.paneForItem(viewer);
      if (!destination || destination.getContainer()?.getWindow() !== window) return;
      const viewerPath = viewer.getPath?.();
      const current = () =>
        activation.isCurrent() &&
        !viewer.destroyed &&
        !viewer.isDestroyed?.() &&
        !destination.isDestroyed() &&
        destination.getContainer()?.getWindow() === window &&
        workspace.paneForItem(viewer) === destination &&
        viewer.getPath?.() === viewerPath;
      // Selecting the PDF in another pane displays it without moving focus
      // away from the original document or replacing the active preview.
      if (
        destination !== pane &&
        destination !== activePane &&
        destination.getActiveItem() !== viewer
      )
        destination.activateItem(viewer, { preservePending: true });
      if (!current()) return;
      const destinationItem = destination.getActiveItem();
      subscriptions.add(
        destination.onWillDestroy(stop),
        destination.onDidChangeWindow(stop),
        destination.onDidRemoveItem(({ item }) => {
          if (item === viewer) stop();
        }),
        destination.onDidChangeActiveItem((item) => {
          if (item !== destinationItem) stop();
        }),
      );
      if (viewer.onDidChangePath) subscriptions.add(viewer.onDidChangePath(stop));
      if (viewer.whenReady) await waitForResult(viewer.whenReady(), signal);
      if (!current()) return;
      if (viewer.scrollToPosition) {
        await waitForResult(
          viewer.scrollToPosition(result.page, result.x, result.y, { signal }),
          signal,
        );
      }
      if (restoreFocus && current()) lumine.views.getView(editor).focus();
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      if (requests.get(window) === request) requests.delete(window);
      stop();
      subscriptions.dispose();
      focus.dispose();
    }
  },
};
