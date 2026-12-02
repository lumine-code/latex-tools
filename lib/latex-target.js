const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");

const EXIT_CODES = {
  10: "Bad command line arguments",
  11: "File not found",
  12: "Failure in making files",
  13: "Error in initialization file",
  20: "Probable bug in latexmk",
};

function commandFor(filePath, sourceText) {
  const args = ["-bibtex", "-interaction=nonstopmode", "-file-line-error"];
  const engine =
    require("./utils").detectEngineFromMagicComment(filePath, sourceText) ||
    lumine.config.get("latex-tools.latexEngine") ||
    "pdflatex";
  args.push(engine === "xelatex" ? "-xelatex" : engine === "lualatex" ? "-lualatex" : "-pdf");
  const verbosity = lumine.config.get("latex-tools.outputVerbosity") || "default";
  if (verbosity === "silent") args.push("-silent");
  if (verbosity === "quiet") args.push("-quiet");
  if (lumine.config.get("latex-tools.enableSynctex")) args.push("-synctex=1");
  if (lumine.config.get("latex-tools.shellEscape")) args.push("-shell-escape");
  args.push(path.basename(filePath));
  return {
    name: `LaTeX: ${path.basename(filePath)}`,
    cmd: lumine.config.get("latex-tools.latexmkPath") || "latexmk",
    args,
    cwd: path.dirname(filePath),
    traceProcess: lumine.config.get("latex-tools.debug") === true,
    shell: false,
  };
}

const isLatexmk = (command) => /^latexmk(?:\.(?:exe|cmd|bat|pl))?$/i.test(path.basename(command));

async function mayRedirectOutputs({ cmd, cwd, args = [], env = {} }) {
  const options = args.map((argument) => argument.replace(/^--/, "-"));
  if (
    !isLatexmk(cmd) ||
    options.some((option) =>
      /^-(?:r|e|cd|(?:aux|out2?|output)-?dir(?:ectory)?|jobname)(?:=|$)/.test(option),
    )
  )
    return true;

  const environment = { ...process.env, ...env };
  if (environment.TEXMFOUTPUT || environment.TEXMF_OUTPUT_DIRECTORY) return true;
  if (options.includes("-norc")) return false;

  const home = environment.HOME || environment.USERPROFILE || os.homedir();
  const xdg = environment.XDG_CONFIG_HOME ?? path.join(home, ".config");
  const systemDirectories =
    process.platform === "win32"
      ? ["C:/latexmk"]
      : ["/etc", "/opt/local/share/latexmk", "/usr/local/share/latexmk", "/usr/local/lib/latexmk"];
  const configuration = [
    path.join(cwd, ".latexmkrc"),
    path.join(cwd, "latexmkrc"),
    path.join(home, ".latexmkrc"),
    path.join(home, "latexmkrc"),
    ...(xdg ? [path.resolve(cwd, xdg, "latexmk", "latexmkrc")] : []),
    ...systemDirectories.flatMap((directory) =>
      ["LatexMk", "latexmkrc", "latexmk.conf"].map((name) => path.join(directory, name)),
    ),
    ...(environment.LATEXMKRCSYS ? [path.resolve(cwd, environment.LATEXMKRCSYS)] : []),
  ];
  const found = await Promise.all(
    configuration.map((file) =>
      fs.promises.stat(file).then(
        () => true,
        (error) => !["ENOENT", "ENOTDIR"].includes(error.code),
      ),
    ),
  );
  return found.some(Boolean);
}

function outputLocks(plan, redirected) {
  const inputs = (plan.args || []).filter((argument) => !argument.startsWith("-"));
  const knownOutputs =
    !redirected &&
    !plan.shell &&
    inputs.length > 0 &&
    inputs.every((input) => /\.tex$/i.test(input) && !/[?*]/.test(input));
  // Keep the original file guard available to backends which only understand
  // path locks. The profile scope also coordinates with other compiler providers.
  const scope = {
    scope: "profile",
    path: path.join(lumine.getConfigDirPath(), "storage", "latexmk-output-guard"),
    mode: knownOutputs ? "shared" : "exclusive",
  };
  if (!knownOutputs) return [plan.cwd, scope];
  const pdfs = inputs.map((input) =>
    path.join(plan.cwd, path.basename(input).replace(/\.tex$/i, ".pdf")),
  );
  return [plan.cwd, scope, ...pdfs];
}

async function outputLocksForPlan(plan, signal) {
  signal?.throwIfAborted();
  const redirected = await mayRedirectOutputs(plan);
  signal?.throwIfAborted();
  return outputLocks(plan, redirected);
}

async function describeExecution(filePath, signal, sourceText) {
  const plan = commandFor(filePath, sourceText);
  signal?.throwIfAborted();
  const redirectedOutput = await mayRedirectOutputs(plan);
  signal?.throwIfAborted();
  const args = [...plan.args];
  const captureOutputPrefix = redirectedOutput && isLatexmk(plan.cmd);
  if (captureOutputPrefix) {
    // Older versions allow the assignment but do not print the report.
    args.splice(-1, 0, "-e", "$aux_out_dir_report = 1;");
  }
  return {
    ...plan,
    args,
    redirectedOutput,
    captureOutputPrefix,
    outputLocks: outputLocks(plan, redirectedOutput),
    ...(redirectedOutput
      ? { artifactScope: "profile", artifacts: [] }
      : {
          exclusiveOutput: filePath.slice(0, -4),
          artifacts: [
            { path: filePath.replace(/\.tex$/i, ".pdf"), kind: "pdf", sourcePath: filePath },
          ],
        }),
  };
}

function outputLocksFor(filePath, signal) {
  return outputLocksForPlan(commandFor(filePath), signal);
}

function commandOutputLocks(plan, signal) {
  const command = isLatexmk(plan.cmd);
  const perlScript =
    /^perl(?:\.exe)?$/i.test(path.basename(plan.cmd)) &&
    /^(?:.*[\\/])?latexmk\.pl$/i.test(plan.args?.[0] ?? "");
  if (!command && !perlScript) return [];
  return outputLocksForPlan(
    perlScript ? { ...plan, cmd: plan.args[0], args: plan.args.slice(1) } : plan,
    signal,
  );
}

function fileSnapshot(filePath) {
  try {
    const stat = fs.statSync(filePath, { bigint: true });
    return {
      version: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(
        ":",
      ),
      changedAt: [stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs]
        .reduce((latest, time) => (time > latest ? time : latest))
        .toString(),
      writtenAt: stat.mtimeNs.toString(),
    };
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

function readLog(logPath) {
  const before = fileSnapshot(logPath);
  if (!before) return null;
  let text;
  try {
    text = fs.readFileSync(logPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
  const after = fileSnapshot(logPath);
  if (!after || before.version !== after.version) return null;
  return { ...after, digest: createHash("sha256").update(text).digest("hex"), text };
}

function sourceFingerprint(filePath) {
  try {
    return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

function snapshotDiagnostics(
  filePath,
  inputPaths = [filePath],
  logPath = filePath.replace(/\.tex$/i, ".log"),
) {
  const log = logPath && readLog(logPath);
  return {
    logPath,
    log: log ? { version: log.version, digest: log.digest } : null,
    sourceFingerprint: sourceFingerprint(filePath),
    inputs: [...new Set([filePath, ...inputPaths])].map((inputPath) => ({
      path: inputPath,
      snapshot: fileSnapshot(inputPath),
    })),
  };
}

function currentLog(logPath, result) {
  // A launcher failure or termination cannot establish ownership of an old log.
  const before = result.plan?.diagnosticSnapshot;
  if (!before || !logPath || result.error || result.signal || result.code == null) return null;
  const log = readLog(logPath);
  if (!log) return null;
  if (
    before.logPath === logPath &&
    (log.version !== before.log?.version || log.digest !== before.log?.digest)
  )
    return log;
  if (
    before.logPath !== logPath &&
    result.job?.startedAt &&
    BigInt(log.writtenAt) > BigInt(result.job.startedAt) * 1000000n
  )
    return log;
  // latexmk may succeed without rerunning TeX. Its existing log is usable only
  // while every source still predates it; ctime catches restored source mtimes.
  if (
    result.code === 0 &&
    before.inputs.every(({ path: inputPath, snapshot }) => {
      const current = fileSnapshot(inputPath);
      return (
        snapshot &&
        current?.version === snapshot.version &&
        BigInt(current.changedAt) <= BigInt(log.writtenAt)
      );
    })
  )
    return { ...log, reused: true };
  return null;
}

function diagnosticsFor(filePath, result, logPath = filePath.replace(/\.tex$/i, ".log")) {
  const LogParser = require("./log-parser");
  const log = currentLog(logPath, result);
  let messages = log ? new LogParser().parse(log.text, filePath) : [];
  // An unchanged failure log cannot describe a successful no-op invocation.
  if (log?.reused && messages.some((message) => message.severity === "error")) messages = [];
  const failed = Boolean(result.error) || (result.code != null && result.code !== 0);
  const verbosity = lumine.config.get("latex-tools.outputVerbosity") || "default";
  const filtered = messages.filter((message) => {
    if (failed) return message.severity === "error";
    return verbosity === "extended" || !["info", "hint"].includes(message.severity);
  });
  if (failed && filtered.length === 0) {
    filtered.push({
      severity: "error",
      excerpt: result.error?.message || EXIT_CODES[result.code] || "LaTeX compiler error",
      location: {
        fullPath: filePath,
        position: { start: { row: 0, column: 0 }, end: { row: 0, column: 1 } },
      },
    });
  }
  const seen = new Set();
  return filtered.flatMap((message) => {
    const { start, end } = message.location.position;
    const key = `${message.severity}|${message.location.fullPath}|${start.row}:${start.column}|${message.excerpt}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [
      {
        severity: message.severity,
        excerpt: message.excerpt,
        description: message.description || undefined,
        location: {
          file: message.location.fullPath,
          position: [
            [start.row, start.column],
            [end.row, end.column],
          ],
        },
        ...(message.logRange
          ? { reference: { file: logPath, position: message.logRange[0] } }
          : {}),
      },
    ];
  });
}

module.exports = {
  commandFor,
  commandOutputLocks,
  describeExecution,
  diagnosticsFor,
  outputLocksFor,
  snapshotDiagnostics,
  sourceFingerprint,
};
