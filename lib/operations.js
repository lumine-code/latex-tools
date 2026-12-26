// Document discovery, auxiliary cleanup and SyncTeX are LaTeX domain operations.
function runSyncTex(args, signal) {
  const { execFile } = require("node:child_process");
  const executable = lumine.config.get("latex-tools.synctexPath") || "synctex";
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      args,
      {
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 1024 * 1024,
        killSignal: "SIGKILL",
        windowsHide: true,
        signal,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

module.exports = ({ path, normalizePathForTex }) => {
  const isTexPath = (filePath) => typeof filePath === "string" && /\.tex$/i.test(filePath);
  const allowsDiscovery = (filePath) =>
    typeof lumine === "undefined" ||
    !lumine.workspace?.getTextEditorsForPath ||
    require("./document-analysis").allowsAutomaticBuild(filePath);

  function hasRootDocumentMarkers(content) {
    return (
      /\\documentclass(?:\[[^\]]*\])?\s*\{/.test(content) || /\\begin\s*\{document\}/.test(content)
    );
  }

  function resolveTexReference(baseDir, reference) {
    const cleanReference = reference.trim().replace(/^["']|["']$/g, "");
    if (!cleanReference) {
      return null;
    }

    const resolvedPath = path.resolve(baseDir, cleanReference);
    return isTexPath(resolvedPath) ? resolvedPath : `${resolvedPath}.tex`;
  }

  function collectTexReferences(content, candidateDir) {
    const references = [];
    const includePattern = /\\(?:input|include|subfile)\s*\{([^}]+)\}/g;
    const importPattern = /\\(?:sub)?import\s*\{([^}]*)\}\s*\{([^}]+)\}/g;
    let match;

    while ((match = includePattern.exec(content))) {
      const includedPath = resolveTexReference(candidateDir, match[1]);
      if (includedPath) {
        references.push(includedPath);
      }
    }

    while ((match = importPattern.exec(content))) {
      const importDir = path.resolve(candidateDir, match[1].trim());
      const includedPath = resolveTexReference(importDir, match[2]);
      if (includedPath) {
        references.push(includedPath);
      }
    }

    return references;
  }

  return {
    cleanFile(filePath) {
      const cleanPatterns = lumine.config.get("latex-tools.cleanExtensions") || [];
      if (cleanPatterns.length === 0) {
        lumine.notifications.addWarning("No auxiliary file extensions configured", {
          detail: "Please configure auxiliary file extensions in latex-tools settings.",
          dismissable: true,
        });
        return;
      }
      let deletedFiles, failedFiles;
      try {
        ({ deletedFiles, failedFiles } = require("./auxiliary-files").cleanAuxiliaries(
          filePath,
          cleanPatterns,
          { layout: this.outputLayouts.get(normalizePathForTex(filePath)) },
        ));
      } catch (error) {
        lumine.notifications.addError("Failed to read directory", {
          detail: error.message,
          dismissable: true,
        });
        return;
      }

      // Show results
      if (deletedFiles.length > 0) {
        lumine.notifications.addSuccess(`Cleaned ${deletedFiles.length} auxiliary file(s)`, {
          detail: deletedFiles.join("\n"),
          detailCollapsed: deletedFiles.length > 1,
          dismissable: true,
        });
      } else {
        lumine.notifications.addInfo("No auxiliary files found to clean");
      }

      if (failedFiles.length > 0) {
        lumine.notifications.addWarning(`Failed to delete ${failedFiles.length} file(s)`, {
          detail: failedFiles.join("\n"),
          detailCollapsed: failedFiles.length > 1,
          dismissable: true,
        });
      }

      // Clear linter messages
      this.cleanLinter(filePath);
    },

    getDiagnosticPaths(filePath, recorderPaths = [filePath.replace(/\.tex$/i, ".fls")]) {
      const fs = require("node:fs");
      const paths = new Set([filePath]);
      const pending = [filePath];
      // The recorder does not exist before the first compilation. Discover
      // explicit inputs too, so diagnostic snapshots cover included sources.
      while (pending.length) {
        const source = pending.pop();
        if (!allowsDiscovery(source) || !fs.existsSync(source)) continue;
        for (const reference of collectTexReferences(
          fs.readFileSync(source, "utf8"),
          path.dirname(source),
        )) {
          if (paths.has(reference)) continue;
          paths.add(reference);
          pending.push(reference);
        }
      }
      const directory = path.dirname(filePath);
      const projectPath = lumine.project.relativizePath(filePath)[0] || directory;
      const outputPaths = new Set([normalizePathForTex(filePath.replace(/\.tex$/i, ".pdf"))]);
      const layout = this.outputLayouts?.get(normalizePathForTex(filePath));
      if (layout) {
        outputPaths.add(
          normalizePathForTex(path.join(layout.outputDirectory, `${layout.basename}.pdf`)),
        );
        if (layout.pdfPath) outputPaths.add(normalizePathForTex(layout.pdfPath));
      }
      for (const recorderPath of recorderPaths) {
        const recorder = require("./output-layout").readRecorder(recorderPath, directory);
        for (const input of recorder?.inputs ?? []) {
          const relative = path.relative(projectPath, input);
          // Auxiliary files belong to the build, not its source revision, even
          // when TeX reads them in a later pass.
          if (
            !relative.startsWith("..") &&
            !path.isAbsolute(relative) &&
            !outputPaths.has(normalizePathForTex(input)) &&
            /\.(?:tex|bib|sty|cls|bst|def|cfg|clo|png|jpe?g|pdf|eps|svg)$/i.test(input)
          )
            paths.add(input);
        }
      }
      return [...paths];
    },

    ...require("./root-discovery")({
      normalizePathForTex,
      allowsDiscovery,
      collectTexReferences,
      hasRootDocumentMarkers,
    }),

    async syncToPdf(texPath, line, column = 0, { signal } = {}) {
      if (signal?.aborted || !texPath || !isTexPath(texPath)) {
        return null;
      }

      const rootPath = await this.getRootFilePathAsync(texPath, signal);
      if (!rootPath || signal?.aborted) {
        return null;
      }

      const pdfPath = this.pdfPathForRoot(rootPath);
      if (!pdfPath) return null;
      const syncPath = pdfPath.replace(/\.pdf$/i, ".synctex.gz");
      const fs = require("fs");

      if (!fs.existsSync(syncPath)) {
        if (lumine.config.get("latex-tools.debug")) {
          console.log("[LaTeX Tools] SyncTeX file not found:", syncPath);
        }
        return null;
      }

      try {
        const result = await runSyncTex(
          ["view", "-i", `${line}:${column}:${texPath}`, "-o", pdfPath],
          signal,
        );
        if (signal?.aborted) return null;

        // Parse synctex output
        const pageMatch = result.match(/Page:(\d+)/);
        const xMatch = result.match(/x:([\d.]+)/);
        const yMatch = result.match(/y:([\d.]+)/);
        const widthMatch = result.match(/W:([\d.]+)/);
        const heightMatch = result.match(/H:([\d.]+)/);

        if (pageMatch) {
          return {
            page: parseInt(pageMatch[1], 10),
            x: xMatch ? parseFloat(xMatch[1]) : 0,
            y: yMatch ? parseFloat(yMatch[1]) : 0,
            width: widthMatch ? parseFloat(widthMatch[1]) : 0,
            height: heightMatch ? parseFloat(heightMatch[1]) : 0,
            pdfPath,
            rootPath,
          };
        }

        return null;
      } catch (error) {
        if (!signal?.aborted && lumine.config.get("latex-tools.debug")) {
          console.error("[LaTeX Tools] SyncTeX forward sync failed:", error);
        }
        return null;
      }
    },

    async syncToSource(pdfPath, page, x, y, { signal } = {}) {
      if (signal?.aborted || !pdfPath || !/\.pdf$/i.test(pdfPath)) {
        return null;
      }

      const syncPath = pdfPath.replace(/\.pdf$/i, ".synctex.gz");
      const fs = require("fs");

      if (!fs.existsSync(syncPath)) {
        if (lumine.config.get("latex-tools.debug")) {
          console.log("[LaTeX Tools] SyncTeX file not found:", syncPath);
        }
        return null;
      }

      try {
        const result = await runSyncTex(["edit", "-o", `${page}:${x}:${y}:${pdfPath}`], signal);
        if (signal?.aborted) return null;

        // Parse synctex output
        const inputMatch = result.match(/Input:(.+)/);
        const lineMatch = result.match(/Line:(\d+)/);
        const columnMatch = result.match(/Column:(\d+)/);

        if (inputMatch && lineMatch) {
          const buildService = this.buildService;
          const association =
            buildService?.getArtifactTarget(pdfPath) ??
            (await buildService?.findArtifactTarget?.(pdfPath, { signal }));
          if (signal?.aborted) return null;
          const directory =
            this.buildService === buildService && association?.providerId === "latex-tools"
              ? path.dirname(association.filePath)
              : path.dirname(pdfPath);
          return {
            file: path.resolve(directory, inputMatch[1].trim()),
            line: parseInt(lineMatch[1], 10),
            column: columnMatch ? parseInt(columnMatch[1], 10) : 0,
          };
        }

        return null;
      } catch (error) {
        if (!signal?.aborted && lumine.config.get("latex-tools.debug")) {
          console.error("[LaTeX Tools] SyncTeX backward sync failed:", error);
        }
        return null;
      }
    },
  };
};
