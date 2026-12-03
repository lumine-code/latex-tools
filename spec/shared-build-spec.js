const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");

describe("LaTeX compilation through the shared Tasks service", () => {
  let main, service, directory, source, children, spawn, editors, previousPaths;
  beforeEach(async () => {
    jasmine.useRealClock();
    previousPaths = lumine.project.getPaths();
    const language = await lumine.packages.activatePackage("language-text");
    await language.resourceLoadPromise;
    await lumine.packages.activatePackage("tasks");
    main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
    service = main.buildService;
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "latex-shared-build-")),
    );
    source = path.join(directory, "document.tex");
    fs.writeFileSync(source, "% !TEX program = xelatex\n\\documentclass{article}\n");
    const stat = fs.promises.stat;
    spyOn(fs.promises, "stat").and.callFake((filePath, ...args) => {
      if (
        typeof filePath === "string" &&
        /^\.?latexmk(?:rc|\.conf)?$/i.test(path.basename(filePath)) &&
        !filePath.startsWith(directory + path.sep)
      )
        return Promise.reject(
          Object.assign(new Error("Fixture uses its own rc"), { code: "ENOENT" }),
        );
      return stat.call(fs.promises, filePath, ...args);
    });
    lumine.project.setPaths([directory]);
    children = [];
    editors = [];
    const nativeSpawn = childProcess.spawn;
    spawn = spyOn(childProcess, "spawn").and.callFake((command, ...args) => {
      if (command !== "latexmk") return nativeSpawn.call(childProcess, command, ...args);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = jasmine.createSpy("stop compiler").and.callFake((signal) => {
        child.emit("close", null, signal);
      });
      children.push(child);
      return child;
    });
  });

  function latestCompilerCall() {
    return spawn.calls
      .all()
      .filter((call) => call.args[0] === "latexmk")
      .at(-1);
  }
  function waitForCompilers(count = 1) {
    return conditionPromise(() => children.length === count, "LaTeX compiler launch");
  }
  afterEach(async () => {
    for (const editor of editors) editor.destroy();
    await lumine.packages.deactivatePackage("latex-tools");
    lumine.project.setPaths(previousPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    const owned = fs.realpathSync.native(directory);
    if (
      path.dirname(owned) !== fs.realpathSync.native(os.tmpdir()) ||
      !path.basename(owned).startsWith("latex-shared-build-")
    )
      throw new Error("Unsafe fixture cleanup");
    fs.rmSync(owned, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("declares the PDF before launch and gives build the latexmk command and parsed log", async () => {
    const starts = [];
    const lease = service.onDidStartJob((job) =>
      starts.push(job.artifacts.map((artifact) => ({ ...artifact }))),
    );
    const job = main.providePdfBuildProvider().build(source);
    await waitForCompilers();
    expect(children.length).toBe(1);
    expect(latestCompilerCall().args[0]).toBe("latexmk");
    expect(latestCompilerCall().args[1]).toContain("-xelatex");
    expect(latestCompilerCall().args[1].at(-1)).toBe("document.tex");
    expect(job.plan.exclusiveOutput).toBe(source.replace(/\.tex$/, ""));
    expect(job.plan.traceProcess).toBe(false);
    expect(starts).toEqual([
      [{ path: source.replace(/\.tex$/, ".pdf"), kind: "pdf", sourcePath: source }],
    ]);
    fs.writeFileSync(
      source.replace(/\.tex$/, ".log"),
      "This is XeTeX\nLaTeX Warning: Reference undefined on input line 3\n",
    );
    children[0].stdout.emit("data", Buffer.from("latexmk output\n"));
    children[0].emit("close", 0, null);
    await job.completion;
    expect(job.state).toBe("passed");
    expect(job.stdout).toBe("latexmk output\n");
    expect(
      service.getMessages({ providerId: "latex-tools", filePath: source })[0].location
        .position[0][0],
    ).toBe(2);
    expect(main.getBuildState(source).status).toBe("success");
    lease.dispose();
  });

  it("publishes and runs the PDF action for a successful retained execution", async () => {
    const job = main.runCompilation(source);
    await waitForCompilers();
    const pdf = source.replace(/\.tex$/, ".pdf");
    fs.writeFileSync(pdf, "%PDF-1.7\nOwned compiled output\n");
    children[0].emit("close", 0, null);
    await job.completion;
    expect(service.getActions(job).map(({ id, label }) => ({ id, label }))).toEqual([
      { id: "open-pdf", label: "Open PDF" },
    ]);
    const open = spyOn(lumine.workspace, "open").and.resolveTo({});

    expect(await service.runAction(job, "open-pdf")).toBeTrue();

    expect(open.calls.mostRecent().args[0]).toBe(pdf);
    expect(service.getArtifactTarget(pdf)).toEqual({ providerId: "latex-tools", filePath: source });
  });

  for (const [code, state] of [
    [0, "passed"],
    [12, "failed"],
  ]) {
    it(`keeps ${state} command compilation in the background`, async () => {
      jasmine.attachToDOM(lumine.workspace.getElement());
      const build = (await lumine.packages.activatePackage("tasks")).mainModule;
      const ensurePanel = spyOn(build, "ensurePanel").and.callThrough();
      const editor = await lumine.workspace.open(source);
      editors.push(editor);
      expect(build.panel).toBeNull();
      expect(build.isTasksPanelVisible()).toBeFalse();
      expect(lumine.commands.canDispatch(editor.getElement(), "latex-tools:compile")).toBeTrue();

      await lumine.commands.dispatch(editor.getElement(), "latex-tools:compile");
      const job = service.getJob({ providerId: "latex-tools", filePath: source });
      expect(job).toBeTruthy();
      await waitForCompilers();
      expect(job.state).toBe("running");
      expect(ensurePanel).not.toHaveBeenCalled();
      fs.writeFileSync(
        source.replace(/\.tex$/, ".log"),
        code
          ? "This is XeTeX\n! Undefined control sequence.\nl.5 \\badcommand\n"
          : "This is XeTeX\n",
      );
      children[0].stdout.emit("data", Buffer.from("command compilation output\n"));
      children[0].emit("close", code, null);
      await job.completion;

      expect(job.state).toBe(state);
      expect(job.stdout).toBe("command compilation output\n");
      expect(service.getJobs({ providerId: "latex-tools" })).toContain(job);
      expect(ensurePanel).not.toHaveBeenCalled();
      expect(build.panel).toBeNull();
      expect(build.isTasksPanelVisible()).toBeFalse();
      expect(build.statusNewIndicator.hidden).toBeFalse();
      expect(build.statusElement.dataset.new).toBe("1");
      expect(build.statusElement.dataset.state).toBe(state);
    });
  }

  it("uses one job for a root and its child and keeps other documents independent", async () => {
    const child = path.join(directory, "chapter.tex");
    const independent = path.join(directory, "independent");
    fs.mkdirSync(independent);
    const other = path.join(independent, "other.tex");
    fs.writeFileSync(child, "% !TEX root = document.tex\nChapter\n");
    fs.writeFileSync(other, "\\documentclass{article}\n");
    const rootJob = service.run({ providerId: "latex-tools", filePath: child, reason: "manual" });
    expect(main.runCompilation(source)).toBe(rootJob);
    const otherJob = main.runCompilation(other);
    await waitForCompilers(2);
    expect(children.length).toBe(2);
    expect(service.getJobs({ providerId: "latex-tools", activeOnly: true }).length).toBe(2);
    children[0].emit("close", 0, null);
    children[1].emit("close", 0, null);
    await Promise.all([rootJob.completion, otherJob.completion]);
  });

  it("serializes different roots that write auxiliary files in the same directory", async () => {
    const other = path.join(directory, "other.tex");
    fs.writeFileSync(other, "\\documentclass{article}\n\\include{chapter}\n");
    fs.appendFileSync(source, "\\include{chapter}\n");
    const first = main.runCompilation(source);
    await waitForCompilers();
    const second = main.runCompilation(other);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(second.state).toBe("preparing");
    expect(children.length).toBe(1);
    children[0].emit("close", 0, null);
    await first.completion;
    await waitForCompilers(2);
    children[1].emit("close", 0, null);
    await second.completion;
  });

  for (const redirected of [false, true]) {
    it(`waits for another writer's PDF reservation${redirected ? " when the output layout is unknown" : ""}`, async () => {
      if (redirected) fs.writeFileSync(path.join(directory, "latexmkrc"), "$out_dir = 'remote';\n");
      const output = redirected
        ? path.join(directory, "remote", "document.pdf")
        : source.replace(/\.tex$/, ".pdf");
      const { promise: held, resolve: hold } = Promise.withResolvers();
      const { promise: writing, resolve: finishWriting } = Promise.withResolvers();
      const other = service.withOutputLocks([output], () => {
        hold();
        return writing;
      });
      await held;
      const job = main.runCompilation(source);
      try {
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(job.state).toBe("preparing");
        expect(children.length).toBe(0);
      } finally {
        finishWriting();
        await other;
      }
      await waitForCompilers();
      children[0].emit("close", 0, null);
      await job.completion;
    });
  }

  it("coordinates configured latexmk commands when their options can redirect the output", async () => {
    const configDirectory = path.join(directory, ".lumine");
    const independent = path.join(directory, "independent");
    fs.mkdirSync(configDirectory);
    fs.mkdirSync(independent);
    fs.writeFileSync(path.join(independent, "other.tex"), "\\documentclass{article}\n");
    fs.writeFileSync(
      path.join(configDirectory, "tasks.json"),
      JSON.stringify({
        tasks: [
          {
            name: "Configured LaTeX",
            cmd: "latexmk",
            cwd: independent,
            args: [`-outdir=${directory}`, "-jobname=document", "other.tex"],
          },
        ],
      }),
    );
    const build = (await lumine.packages.activatePackage("tasks")).mainModule;
    await build.refreshTargets();
    const first = main.runCompilation(source);
    await waitForCompilers();
    const target = build.targets.find((candidate) => candidate.name === "Configured LaTeX");
    expect(target).toBeDefined();
    if (!target) return;
    const second = await build.runTarget(target);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(second.state).toBe("preparing");
    expect(children.length).toBe(1);
    children[0].emit("close", 0, null);
    await first.completion;
    await waitForCompilers(2);
    expect(latestCompilerCall().args[2].cwd).toBe(independent);
    children[1].emit("close", 0, null);
    await second.completion;
  });

  it("publishes the verified redirected PDF and removes only its own auxiliaries", async () => {
    const aux = path.join(directory, "aux files");
    const rendered = path.join(directory, "rendered files");
    const delivery = path.join(directory, "delivery");
    const previousPdf = source.replace(/\.tex$/, ".pdf");
    fs.writeFileSync(previousPdf, "%PDF previous default output\n");
    fs.writeFileSync(path.join(directory, ".latexmkrc"), "$out_dir = 'rendered files';\n");
    for (const output of [aux, rendered, delivery]) fs.mkdirSync(output);
    const job = main.runCompilation(source);
    await waitForCompilers();
    expect(job.artifacts).toEqual([]);
    expect(latestCompilerCall().args[1]).toContain("$aux_out_dir_report = 1;");
    const pdf = path.join(delivery, "published report.pdf");
    fs.writeFileSync(pdf, "%PDF redirected delivery\n");
    fs.writeFileSync(path.join(aux, "published report.aux"), "compiler output\n");
    fs.writeFileSync(path.join(aux, "unrelated.aux"), "unrelated\n");
    fs.writeFileSync(
      path.join(aux, "published report.fls"),
      [
        `PWD ${directory}`,
        "INPUT document.tex",
        "OUTPUT rendered files/published report.pdf",
        "",
      ].join("\n"),
    );
    children[0].stdout.emit(
      "data",
      Buffer.from(
        [
          "Latexmk: Normalized aux dir, out dir, out2 dir:",
          "  'aux files', 'rendered files', 'delivery'",
          "Latexmk: Base name of generated files:",
          "  'published report'",
          "",
        ].join("\n"),
      ),
    );
    children[0].emit("close", 0, null);
    await job.completion;
    expect(job.artifacts).toEqual([{ path: pdf, kind: "pdf", sourcePath: source }]);
    expect(main.getPdfPathForFile(source)).toBe(pdf);
    expect(service.getActions(job).map(({ id }) => id)).toEqual(["open-pdf"]);
    main.cleanFile(source);
    expect(fs.existsSync(path.join(aux, "published report.aux"))).toBeFalse();
    expect(fs.existsSync(path.join(aux, "unrelated.aux"))).toBeTrue();
    expect(fs.existsSync(previousPdf)).toBeTrue();
  });

  it("does not offer a stale default PDF when a redirected build cannot verify its output", async () => {
    fs.writeFileSync(source.replace(/\.tex$/, ".pdf"), "%PDF previous default output\n");
    fs.writeFileSync(path.join(directory, ".latexmkrc"), "$out_dir = 'rendered';\n");
    const job = main.runCompilation(source);
    await waitForCompilers();
    children[0].emit("close", 0, null);
    await job.completion;
    expect(job.artifacts).toEqual([]);
    expect(main.getPdfPathForFile(source)).toBeNull();
    expect(service.getActions(job)).toEqual([]);
  });

  it("saves the selected chapter before resolving its changed root from the Tasks target picker", async () => {
    const childPath = path.join(directory, "chapter.tex");
    const rootPath = path.join(directory, "new-root.tex");
    const unrelatedPath = path.join(directory, "unrelated.txt");
    fs.writeFileSync(childPath, "% !TEX root = document.tex\nOld chapter\n");
    fs.writeFileSync(rootPath, "\\documentclass{article}\nOld root\n");
    fs.writeFileSync(unrelatedPath, "Old unrelated content\n");
    const rootEditor = await lumine.workspace.open(rootPath);
    editors.push(rootEditor);
    const rootText = "% !TEX program = lualatex\n\\documentclass{article}\nNew root\n";
    rootEditor.setText(rootText);
    const unrelatedEditor = await lumine.workspace.open(unrelatedPath);
    editors.push(unrelatedEditor);
    unrelatedEditor.setText("Unrelated unsaved change\n");
    const childEditor = await lumine.workspace.open(childPath);
    editors.push(childEditor);
    const childText = "% !TEX root = new-root.tex\nNew chapter\n";
    childEditor.setText(childText);
    const build = (await lumine.packages.activatePackage("tasks")).mainModule;
    lumine.config.set("tasks.saveOnBuild", true);
    await build.refreshTargets();
    const target = build.targets.find((candidate) => candidate.providerId === "latex-tools");
    expect(target?.filePath).toBe(childPath);
    if (!target) return;
    let startedLease;
    const started = new Promise((resolve) => {
      startedLease = service.onDidStartJob((job) => {
        if (job.providerId === "latex-tools") resolve(job);
      });
    });
    try {
      const job = await build.runTarget(target);
      await started;
      await waitForCompilers();
      expect(job.filePath).toBe(rootPath);
      expect(fs.readFileSync(childPath, "utf8")).toBe(childText);
      expect(fs.readFileSync(rootPath, "utf8")).toBe(rootText);
      expect(fs.readFileSync(unrelatedPath, "utf8")).toBe("Old unrelated content\n");
      expect(latestCompilerCall().args[1]).toContain("-lualatex");
      expect(latestCompilerCall().args[1].at(-1)).toBe("new-root.tex");
      children[0].emit("close", 0, null);
      await job.completion;
    } finally {
      startedLease.dispose();
    }
  });

  it("withdraws its provider, jobs and observations when deactivated", async () => {
    main.setCompileOnSaveForFile(source, true);
    const job = main.runCompilation(source);
    await waitForCompilers();
    expect(children.length).toBe(1);
    await lumine.packages.deactivatePackage("latex-tools");
    await job.completion;
    expect(job.state).toBe("cancelled");
    expect(children[0].kill).toHaveBeenCalled();
    expect(service.getObserved({ providerId: "latex-tools" })).toEqual([]);
    expect(
      service.run({ providerId: "latex-tools", filePath: source, reason: "manual" }),
    ).toBeNull();
  });

  it("cleans successful builds and retains recorder dependencies only for the unchanged source", async () => {
    lumine.config.set("latex-tools.cleanAuxFiles", true);
    lumine.config.set("latex-tools.cleanExtensions", ["{basename}.*"]);
    main.setCompileOnSaveForFile(source, true);
    const job = main.runCompilation(source);
    await waitForCompilers();
    expect(latestCompilerCall().args[1]).not.toContain("-c");
    const bibliography = path.join(directory, "references.bib");
    const figure = path.join(directory, "figure.pdf");
    const output = source.replace(/\.tex$/, ".pdf");
    const sync = source.replace(/\.tex$/, ".synctex.gz");
    const auxiliary = source.replace(/\.tex$/, ".aux");
    const log = source.replace(/\.tex$/, ".log");
    const recorder = source.replace(/\.tex$/, ".fls");
    for (const file of [bibliography, figure, output, sync, auxiliary])
      fs.writeFileSync(file, "owned fixture");
    fs.writeFileSync(log, "This is XeTeX\nLaTeX Warning: Reference undefined on input line 3\n");
    fs.writeFileSync(recorder, `INPUT ${bibliography}\nINPUT ${figure}\nINPUT ${auxiliary}\n`);
    children[0].emit("close", 0, null);
    await job.completion;
    expect(job.state).toBe("passed");
    expect(job.diagnostics[0].severity).toBe("warning");
    expect(job.diagnostics[0].location.position[0][0]).toBe(2);
    expect(job.diagnostics[0].reference).toBeUndefined();
    for (const file of [source, output, sync, bibliography, figure])
      expect(fs.existsSync(file)).toBe(true);
    for (const file of [auxiliary, log, recorder]) expect(fs.existsSync(file)).toBe(false);
    expect(main.getDiagnosticPaths(source)).toContain(bibliography);
    expect(main.getDiagnosticPaths(source)).toContain(figure);
    expect(main.getDiagnosticPaths(source)).not.toContain(auxiliary);
    const chapter = path.join(directory, "new-chapter.tex");
    fs.unlinkSync(source);
    fs.writeFileSync(source, "\\documentclass{article}\n\\input{new-chapter}\n");
    expect(main.getDiagnosticPaths(source)).toEqual([source, chapter]);
  });

  it("retains a failed build's log and auxiliary files for investigation", async () => {
    lumine.config.set("latex-tools.cleanAuxFiles", true);
    const job = main.runCompilation(source);
    await waitForCompilers();
    const log = source.replace(/\.tex$/, ".log");
    const auxiliary = source.replace(/\.tex$/, ".aux");
    fs.writeFileSync(log, "This is XeTeX\n! Undefined control sequence.\nl.5 \\badcommand\n");
    fs.writeFileSync(auxiliary, "owned auxiliary");
    children[0].emit("close", 12, null);
    await job.completion;
    expect(job.state).toBe("failed");
    expect(job.diagnostics[0].excerpt).toBe("Undefined control sequence.");
    expect(fs.existsSync(log)).toBe(true);
    expect(fs.existsSync(auxiliary)).toBe(true);
  });

  it("restricts automatic wildcard and extension cleanup to the compiled document", async () => {
    lumine.config.set("latex-tools.cleanAuxFiles", true);
    lumine.config.set("latex-tools.cleanExtensions", ["*.aux", "chapter.log"]);
    const job = main.runCompilation(source);
    await waitForCompilers();
    const [owned, other, siblingSource, siblingAux, siblingLog] = [
      "document.aux",
      "other.aux",
      "document.chapter.tex",
      "document.chapter.aux",
      "document.chapter.log",
    ].map((file) => path.join(directory, file));
    for (const file of [owned, other, siblingSource, siblingAux, siblingLog])
      fs.writeFileSync(file, "owned fixture");
    children[0].emit("close", 0, null);
    await job.completion;
    expect(job.state).toBe("passed");
    expect(fs.existsSync(owned)).toBe(false);
    for (const file of [other, siblingSource, siblingAux, siblingLog])
      expect(fs.existsSync(file)).toBe(true);
  });

  it("reports a launcher failure instead of errors from an earlier compilation", async () => {
    const log = source.replace(/\.tex$/, ".log");
    const oldLog = "This is XeTeX\n! Undefined control sequence.\nl.5 \\oldcommand\n";
    fs.writeFileSync(log, oldLog);
    const job = main.runCompilation(source);
    await waitForCompilers();
    children[0].emit("error", new Error("Unable to launch this compiler"));
    children[0].emit("close", null, null);
    await job.completion;
    expect(job.state).toBe("failed");
    expect(job.diagnostics.map((message) => message.excerpt)).toEqual([
      "Unable to launch this compiler",
    ]);
    expect(fs.readFileSync(log, "utf8")).toBe(oldLog);
  });

  it("does not reuse an unchanged old log when latexmk fails before writing a new one", async () => {
    const log = source.replace(/\.tex$/, ".log");
    fs.writeFileSync(log, "This is XeTeX\n! Undefined control sequence.\nl.5 \\oldcommand\n");
    const job = main.runCompilation(source);
    await waitForCompilers();
    children[0].emit("close", 12, null);
    await job.completion;
    expect(job.diagnostics.map((message) => message.excerpt)).toEqual(["Failure in making files"]);
    expect(fs.existsSync(log)).toBe(true);
  });

  it("preserves warnings when successful latexmk has nothing to rebuild", async () => {
    const log = source.replace(/\.tex$/, ".log");
    fs.writeFileSync(log, "This is XeTeX\nLaTeX Warning: Reference undefined on input line 3\n");
    const job = main.runCompilation(source);
    await waitForCompilers();
    children[0].stdout.emit("data", Buffer.from("Latexmk: Nothing to do for 'document.tex'.\n"));
    children[0].emit("close", 0, null);
    await job.completion;
    expect(job.state).toBe("passed");
    expect(job.diagnostics.map((message) => message.severity)).toEqual(["warning"]);
  });

  it("does not present an unchanged failed log as a successful no-op result", async () => {
    const log = source.replace(/\.tex$/, ".log");
    fs.writeFileSync(log, "This is XeTeX\n! Undefined control sequence.\nl.5 \\oldcommand\n");
    const job = main.runCompilation(source);
    await waitForCompilers();
    children[0].emit("close", 0, null);
    await job.completion;
    expect(job.state).toBe("passed");
    expect(job.diagnostics).toEqual([]);
  });

  it("does not mistake a copied old log's recent metadata for a fresh TeX result", async () => {
    const log = source.replace(/\.tex$/, ".log");
    fs.writeFileSync(log, "This is XeTeX\nLaTeX Warning: Reference undefined on input line 3\n");
    const old = new Date("2000-01-01T00:00:00Z");
    fs.utimesSync(log, old, old);
    const job = main.runCompilation(source);
    await waitForCompilers();
    children[0].emit("close", 0, null);
    await job.completion;
    expect(job.state).toBe("passed");
    expect(job.diagnostics).toEqual([]);
  });

  it("rejects an unchanged log after its source is recreated with the original mtime", async () => {
    const log = source.replace(/\.tex$/, ".log");
    fs.writeFileSync(log, "This is XeTeX\nLaTeX Warning: Reference undefined on input line 3\n");
    const original = fs.statSync(source);
    // Preserve the old mtime just as a copy/restore operation can. The new
    // source's ctime must still prevent it inheriting the previous diagnostics.
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.unlinkSync(source);
    fs.writeFileSync(source, "\\documentclass{article}\nNew source\n");
    fs.utimesSync(source, original.atime, original.mtime);
    const job = main.runCompilation(source);
    await waitForCompilers();
    children[0].emit("close", 0, null);
    await job.completion;
    expect(job.state).toBe("passed");
    expect(job.diagnostics).toEqual([]);
    expect(fs.existsSync(log)).toBe(true);
  });

  it("rejects an unchanged log when a chapter has changed since that log was written", async () => {
    const child = path.join(directory, "chapter.tex");
    fs.writeFileSync(source, "\\documentclass{article}\n\\input{chapter}\n");
    fs.writeFileSync(child, "Old chapter\n");
    const log = source.replace(/\.tex$/, ".log");
    fs.writeFileSync(log, "This is XeTeX\nLaTeX Warning: Reference undefined on input line 3\n");
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.writeFileSync(child, "Changed chapter\n");
    const job = main.runCompilation(source);
    await waitForCompilers();
    children[0].emit("close", 0, null);
    await job.completion;
    expect(job.diagnostics).toEqual([]);
  });

  it("accepts a freshly rewritten failure log even when its text has not changed", async () => {
    const log = source.replace(/\.tex$/, ".log");
    const text = "This is XeTeX\n! Undefined control sequence.\nl.5 \\badcommand\n";
    fs.writeFileSync(log, text);
    const job = main.runCompilation(source);
    await waitForCompilers();
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.writeFileSync(log, text);
    children[0].emit("close", 12, null);
    await job.completion;
    expect(job.diagnostics.map((message) => message.excerpt)).toEqual([
      "Undefined control sequence.",
    ]);
  });

  for (const kind of ["source", "pdf"]) {
    it(`cancels a pending ${kind} cleanup when its package generation retires`, async () => {
      let finish;
      const job = {
        state: "running",
        stop: jasmine.createSpy("stop"),
        completion: new Promise((resolve) => {
          finish = resolve;
        }),
      };
      spyOn(service, "getJob").and.returnValue(job);
      spyOn(main, "commandEditor").and.returnValue({ getPath: () => source });
      spyOn(main, "commandDocument").and.returnValue({ filePath: source, pdf: kind === "pdf" });
      spyOn(main, "getRootFilePath").and.returnValue(source);
      const clean = spyOn(main, "cleanFile");
      const cleaning = main.killAndClean();
      expect(job.stop).toHaveBeenCalled();
      await lumine.packages.deactivatePackage("latex-tools");
      main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
      finish();
      await cleaning;
      expect(clean).not.toHaveBeenCalled();
    });
  }

  it("finds chapter dependencies before a recorder exists and excludes generated auxiliary inputs", () => {
    const child = path.join(directory, "chapter.tex");
    const auxiliary = path.join(directory, "document.aux");
    const bibliography = path.join(directory, "references.bib");
    const figure = path.join(directory, "figure.pdf");
    const output = source.replace(/\.tex$/, ".pdf");
    fs.writeFileSync(source, "\\documentclass{article}\n\\input{chapter}\n");
    fs.writeFileSync(child, "Chapter\n");
    expect(main.getDiagnosticPaths(source)).toEqual([source, child]);
    fs.writeFileSync(auxiliary, "generated data");
    fs.writeFileSync(bibliography, "@book{example, title={Example}}\n");
    fs.writeFileSync(figure, "input figure");
    fs.writeFileSync(output, "generated PDF");
    fs.writeFileSync(
      source.replace(/\.tex$/, ".fls"),
      `INPUT ${auxiliary}\nINPUT ${bibliography}\nINPUT ${figure}\nINPUT ${output}\n`,
    );
    expect(main.getDiagnosticPaths(source)).toContain(bibliography);
    expect(main.getDiagnosticPaths(source)).toContain(figure);
    expect(main.getDiagnosticPaths(source)).not.toContain(auxiliary);
    expect(main.getDiagnosticPaths(source)).not.toContain(output);
  });

  it("tracks missing explicit and recorder inputs so their creation invalidates a result", () => {
    const child = path.join(directory, "missing-chapter.tex");
    const imported = path.join(directory, "chapters", "imported.tex");
    const bibliography = path.join(directory, "missing-references.bib");
    fs.writeFileSync(
      source,
      "\\documentclass{article}\n\\input{missing-chapter}\n\\import{chapters/}{imported}\n",
    );
    expect(main.getDiagnosticPaths(source)).toEqual([source, child, imported]);
    fs.writeFileSync(source.replace(/\.tex$/, ".fls"), `INPUT ${bibliography}\n`);
    expect(main.getDiagnosticPaths(source)).toEqual([source, child, imported, bibliography]);
  });
});
