const fs = require("node:fs");
const path = require("node:path");

const pathKey = (filePath) => {
  const absolute = path.resolve(filePath);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
};

function layoutFor(filePath, basename, auxDirectory, outputDirectory, deliveryDirectory) {
  const sourceDirectory = path.dirname(filePath);
  return {
    basename,
    auxDirectory,
    outputDirectory,
    deliveryDirectory,
    logPath: path.join(auxDirectory, `${basename}.log`),
    recorderPaths: [...new Set([auxDirectory, outputDirectory])].map((directory) =>
      path.join(directory, `${basename}.fls`),
    ),
    pdfPath: path.join(deliveryDirectory, `${basename}.pdf`),
    defaultLayout:
      basename === path.basename(filePath).replace(/\.tex$/i, "") &&
      [auxDirectory, outputDirectory, deliveryDirectory].every(
        (directory) => pathKey(directory) === pathKey(sourceDirectory),
      ),
  };
}

function defaultLayoutFor(filePath) {
  const directory = path.dirname(filePath);
  return layoutFor(
    filePath,
    path.basename(filePath).replace(/\.tex$/i, ""),
    directory,
    directory,
    directory,
  );
}

function readRecorder(recordPath, cwd) {
  let text;
  try {
    text = fs.readFileSync(recordPath, "utf8");
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  }
  const lines = text.split(/\r?\n/);
  const recordedCwd = lines.find((line) => line.startsWith("PWD "))?.slice(4);
  const directory = recordedCwd && !recordedCwd.includes("\ufffd") ? recordedCwd : cwd;
  const files = (prefix) =>
    lines
      .filter((line) => line.startsWith(prefix))
      .map((line) => path.resolve(directory, line.slice(prefix.length)));
  return { inputs: files("INPUT "), outputs: files("OUTPUT ") };
}

function verifiedLayoutFor(filePath, plan, stdout) {
  // latexmk reports its normalized directories and generated basename after
  // reading its rc files and before invoking TeX. The recorder identifies the
  // source that actually owns the output files in that reported layout.
  const directories =
    /^Latexmk: Normalized aux dir, out dir, out2 dir:\r?\n\s*'(.*)', '(.*)', '(.*)'\r?$/m.exec(
      stdout,
    );
  const name = /^Latexmk: Base name of generated files:\r?\n\s*'(.*)'\r?$/m.exec(stdout);
  if (
    !directories ||
    !name ||
    [...directories.slice(1), name[1]].some((part) => /[\0\ufffd]/.test(part))
  )
    return null;
  const basename = name[1];
  if (!basename || basename === "." || basename === ".." || /[/\\]/.test(basename)) return null;
  const cwd = plan.cwd || path.dirname(filePath);
  const [, aux, output, delivery] = directories;
  const layout = layoutFor(
    filePath,
    basename,
    path.resolve(cwd, aux),
    path.resolve(cwd, output),
    path.resolve(cwd, delivery),
  );
  const sourceKey = pathKey(filePath);
  for (const recorderPath of layout.recorderPaths) {
    const recorder = readRecorder(recorderPath, cwd);
    const recordedSource = recorder?.inputs.find((input) => /\.tex$/i.test(input));
    if (!recordedSource || pathKey(recordedSource) !== sourceKey) continue;
    const possiblePdfs = [layout.outputDirectory, layout.auxDirectory].map((directory) =>
      pathKey(path.join(directory, `${basename}.pdf`)),
    );
    return {
      ...layout,
      pdfPath: recorder.outputs.some((written) => possiblePdfs.includes(pathKey(written)))
        ? layout.pdfPath
        : null,
    };
  }
  return null;
}

module.exports = { defaultLayoutFor, readRecorder, verifiedLayoutFor };
