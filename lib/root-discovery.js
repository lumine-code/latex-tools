const fs = require("node:fs");
const path = require("node:path");

// Tasks resolves a target synchronously. Interactive commands use the same
// traversal with asynchronous reads and can stop at any filesystem operation.
const sync = {
  read(file) {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return null;
    }
  },
  list(dir) {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  },
  exists: (file) => fs.existsSync(file),
  batch: (scans) => scans.map(runSync),
};

function runSync(scan) {
  let step = scan.next();
  while (!step.done) step = scan.next(step.value);
  return step.value;
}

async function runAsync(scan, signal) {
  let value;
  while (!signal.aborted) {
    const step = scan.next(value);
    if (step.done) return step.value;
    value = await step.value;
  }
  return null;
}

function asynchronous(signal) {
  return {
    read: (file) => fs.promises.readFile(file, { encoding: "utf8", signal }).catch(() => null),
    list: (dir) => fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []),
    exists: (file) =>
      fs.promises.access(file).then(
        () => true,
        () => false,
      ),
    batch: (scans) => Promise.all(scans.map((scan) => runAsync(scan, signal))),
    pause: () => new Promise((resolve) => setImmediate(resolve)),
  };
}

// A scan may overlap a save or a replacement of the source on disk. In
// particular, the magic comment read at the beginning may no longer apply.
async function sourceRevision(file) {
  const stat = await fs.promises.stat(file, { bigint: true }).catch(() => null);
  // Metadata-only updates (e.g. permissions) can change ctime during a read.
  return stat && [stat.dev, stat.ino, stat.mtimeNs, stat.size].join(":");
}

function* recorderIncludes(io, text, directory, source, normalize) {
  let count = 0;
  for (const [line] of text.matchAll(/[^\n]+/g)) {
    if (io.pause && ++count % 1024 === 0) yield io.pause();
    const match = line.replace(/\r$/, "").match(/^INPUT\s+(.+)$/);
    if (!match) continue;
    const input = match[1].trim();
    if (normalize(path.isAbsolute(input) ? input : path.resolve(directory, input)) === source)
      return true;
  }
  return false;
}

module.exports = ({
  normalizePathForTex: normalize,
  allowsDiscovery,
  collectTexReferences,
  hasRootDocumentMarkers,
}) => {
  function* root(io, filePath) {
    const { detectRootFromMagicComment } = require("./utils");
    const visited = new Set([normalize(filePath)]);
    let current = filePath;
    while (true) {
      const text = yield io.read(current);
      const explicit = detectRootFromMagicComment(current, text ?? "");
      if (!explicit || !(yield io.exists(explicit))) break;
      const key = normalize(explicit);
      if (key === normalize(current)) return current;
      if (visited.has(key)) return filePath;
      visited.add(key);
      current = explicit;
    }
    if (current !== filePath || (yield io.exists(filePath.replace(/\.tex$/i, ".synctex.gz"))))
      return current;
    const matches = yield* candidates(io, filePath);
    return matches[0] ?? filePath;
  }

  function* inspect(io, entry, dir, source, references) {
    const recorder = entry.name.endsWith(".fls");
    const input = path.join(dir, entry.name);
    const file = recorder ? input.replace(/\.fls$/, ".tex") : input;
    const key = normalize(file);
    if (key === source || !allowsDiscovery(file)) return null;
    if (recorder && (!allowsDiscovery(input) || !(yield io.exists(file)))) return null;
    const text = yield io.read(input);
    if (text == null) return null;
    if (recorder) {
      if (!(yield* recorderIncludes(io, text, dir, source, normalize))) return null;
    } else {
      const links = collectTexReferences(text, dir);
      references.set(key, links);
      if (!links.length) return null;
    }
    const hasSync = yield io.exists(file.replace(/\.tex$/i, ".synctex.gz"));
    const hasOutput = recorder || hasSync || (yield io.exists(file.replace(/\.tex$/i, ".pdf")));
    if (!hasOutput && !hasRootDocumentMarkers(text)) return null;
    return { file, key, recorder, hasSync, hasOutput };
  }

  function* candidates(io, filePath) {
    const absolute = path.resolve(filePath);
    const source = normalize(absolute);
    const projectPaths = typeof lumine === "undefined" ? [] : (lumine.project?.getPaths?.() ?? []);
    const projects = new Set(projectPaths.map((dir) => normalize(path.resolve(dir))));
    const possible = [];
    // Per scan only. A later request must see changed files and grammar rules.
    const references = new Map();
    const pending = new Map();
    for (let dir = path.dirname(absolute); ; dir = path.dirname(dir)) {
      const files = yield io.list(dir);
      // Keep at most eight candidate files in flight. Batch results stay in
      // directory order, even when a later read completes first.
      const entries = files.filter(
        (entry) => entry.isFile() && (/\.tex$/i.test(entry.name) || entry.name.endsWith(".fls")),
      );
      for (let i = 0; i < entries.length; i += 8) {
        const scans = entries
          .slice(i, i + 8)
          .map((entry) => inspect(io, entry, dir, source, references));
        const matches = yield io.batch(scans);
        for (const candidate of matches) {
          if (!candidate) continue;
          possible.push(candidate);
          if (!candidate.recorder) pending.set(candidate.key, candidate.file);
        }
      }
      if (projects.has(normalize(dir)) || path.dirname(dir) === dir) break;
    }

    // Follow each include once, then walk backwards from the requested file.
    // Shared cycles can have an exit to the source even if the first edge loops.
    const parents = new Map();
    for (const [key, file] of pending) {
      let links = references.get(key);
      if (!links) {
        if (!allowsDiscovery(file)) continue;
        const text = yield io.read(file);
        if (text == null) continue;
        links = collectTexReferences(text, path.dirname(file));
      }
      for (const link of links) {
        const child = normalize(link);
        if (!parents.has(child)) parents.set(child, []);
        parents.get(child).push(key);
        if (child === source) break;
        if (!pending.has(child)) pending.set(child, link);
      }
    }
    const reachable = new Set([source]);
    for (const key of reachable) {
      for (const parent of parents.get(key) ?? []) reachable.add(parent);
    }
    const unique = new Map();
    for (const candidate of possible) {
      if ((candidate.recorder || reachable.has(candidate.key)) && !unique.has(candidate.key)) {
        unique.set(candidate.key, candidate);
      }
    }
    return [...unique.values()]
      .sort(
        (a, b) =>
          Number(b.hasSync) - Number(a.hasSync) || Number(b.hasOutput) - Number(a.hasOutput),
      )
      .map(({ file }) => file);
  }

  return {
    resolveTexRoot: (file) => runSync(root(sync, file)),
    findRootCandidatesForFile: (file) => runSync(candidates(sync, file)),
    async resolveTexRootAsync(file, signal, suspendedRoot) {
      if (signal.aborted) return null;
      const revision = await sourceRevision(file);
      // The Tasks catalog refreshes on editor activation. Keep a manual target
      // available for None without reading that document in the background.
      if (suspendedRoot && !allowsDiscovery(file)) return suspendedRoot;
      const result = await runAsync(root(asynchronous(signal), file), signal);
      if (!result || signal.aborted || revision !== (await sourceRevision(file))) return null;
      return result;
    },
  };
};
