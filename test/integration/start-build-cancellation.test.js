const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("LaTeX root discovery for suspended documents", () => {
  let main, directory, filePath, extraEditors;
  beforeEach(async () => {
    const language = await lumine.packages.activatePackage("language-text");
    await language.resourceLoadPromise;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "latex-discovery-"));
    filePath = path.join(directory, "source.tex");
    fs.writeFileSync(filePath, "source");
    extraEditors = [];
    await lumine.packages.activatePackage("tasks");
    main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
  });
  afterEach(async () => {
    for (const editor of extraEditors) editor.destroy();
    await lumine.packages.deactivatePackage("latex-tools");
    await lumine.fileWatchClient.settlePendingTeardown();
    const owned = fs.realpathSync(directory);
    if (
      path.dirname(owned) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(owned).startsWith("latex-discovery-")
    )
      throw new Error("Unsafe fixture cleanup");
    fs.rmSync(owned, { recursive: true, force: true });
  });
  function createFixture(name, content) {
    const fixture = path.join(directory, name);
    fs.writeFileSync(fixture, content);
    return fixture;
  }
  async function suspend(fixture) {
    const editor = await lumine.workspace.open(fixture);
    extraEditors.push(editor);
    editor.setGrammar(lumine.grammars.nullGrammar);
  }
  it("does not read a suspended sibling root or its recorder during root discovery", async (t) => {
    const candidate = createFixture("suspended.tex", "\\documentclass{article}\n\\input{source}");
    const recorder = createFixture("suspended.fls", `INPUT ${filePath}\n`);
    await suspend(candidate);
    const read = t.mock.method(fs, "readFileSync");
    assert.deepEqual(main.findRootCandidatesForFile(filePath), []);
    const inputs = read.mock.calls.map((call) => call.arguments).map(([input]) => String(input));
    assert.ok(!inputs.includes(candidate));
    assert.ok(!inputs.includes(recorder));
  });

  it("does not read a suspended included source while inspecting another candidate", async (t) => {
    const candidate = createFixture("root.tex", "\\documentclass{article}\n\\input{bridge}");
    const included = createFixture("bridge.tex", "\\input{source}");
    await suspend(included);
    const read = t.mock.method(fs, "readFileSync");
    assert.deepEqual(main.findRootCandidatesForFile(filePath), []);
    const inputs = read.mock.calls.map((call) => call.arguments).map(([input]) => String(input));
    assert.ok(inputs.includes(candidate));
    assert.ok(!inputs.includes(included));
  });
});
