const fs = require("node:fs");
const path = require("node:path");
const { matchesPattern } = require("./utils");

function cleanDirectory(directory, basename, patterns, scoped) {
  const files = fs.readdirSync(directory);
  const normalizeName = (file) => (process.platform === "win32" ? file.toLowerCase() : file);
  let buildOutputs;
  if (scoped) {
    const prefix = normalizeName(`${basename}.`);
    const siblingPrefixes = files
      .filter((file) => /\.tex$/i.test(file))
      .map((file) => normalizeName(file.slice(0, -3)))
      .filter((sibling) => sibling !== prefix && sibling.startsWith(prefix));
    // Restrict automatic cleanup even when the manual patterns are broad.
    buildOutputs = new Set(
      files
        .map(normalizeName)
        .filter(
          (file) =>
            file.startsWith(prefix) && !siblingPrefixes.some((root) => file.startsWith(root)),
        ),
    );
  }
  const attempted = new Set();
  const deletedFiles = [];
  const failedFiles = [];
  for (const pattern of patterns) {
    const wildcard = pattern.includes("*") || pattern.includes("?");
    const candidates = wildcard
      ? files.filter((file) => matchesPattern(file, pattern, basename))
      : [`${basename}.${pattern}`];
    for (const file of candidates) {
      const fullPath = path.join(directory, file);
      // Source, document output and the map used by PDF navigation survive
      // even an explicitly configured broad wildcard.
      if (
        (buildOutputs && !buildOutputs.has(normalizeName(file))) ||
        [".tex", ".pdf"].includes(path.extname(file).toLowerCase()) ||
        /\.synctex(?:\.gz)?$/i.test(file) ||
        attempted.has(fullPath) ||
        !fs.existsSync(fullPath)
      )
        continue;
      attempted.add(fullPath);
      try {
        fs.unlinkSync(fullPath);
        deletedFiles.push(file);
      } catch {
        failedFiles.push(file);
      }
    }
  }
  return { deletedFiles, failedFiles };
}

function cleanAuxiliaries(filePath, patterns, { afterBuild = false, layout } = {}) {
  const deletedFiles = [];
  const failedFiles = [];
  if (layout === null) return { deletedFiles, failedFiles };
  const directories = layout
    ? new Set([layout.auxDirectory, layout.outputDirectory])
    : [path.dirname(filePath)];
  const basename = layout?.basename ?? path.basename(filePath).replace(/\.tex$/i, "");
  for (const directory of directories) {
    const report = cleanDirectory(
      directory,
      basename,
      patterns,
      afterBuild || layout?.defaultLayout === false,
    );
    deletedFiles.push(...report.deletedFiles);
    failedFiles.push(...report.failedFiles);
  }
  return { deletedFiles, failedFiles };
}

module.exports = { cleanAuxiliaries };
