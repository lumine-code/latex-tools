const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Range } = require("lumine");

describe("LaTeX equation help", () => {
  let editor, provider;

  beforeEach(async (t) => {
    editor = await globalThis.grammarFixtures.open(t, "language-latex", "text.tex.latex");
    const main = (await lumine.packages.activatePackage("latex-tools")).mainModule;
    provider = main.provideContextHelp();
  });

  async function setSource(source) {
    editor.setText(source);
    await editor.whenGrammarSettled();
  }

  it("provides an independent local SVG for each view alongside symbol documentation", async (t) => {
    const main = (await lumine.packages.activatePackage("documentation-view")).mainModule;
    const registry = main.provideContextHelpRegistry();
    const other = main.consumeContextHelp({
      grammarScopes: ["text.tex.latex"],
      getHelp: () => ({ contents: { kind: "plaintext", value: "Another answer" } }),
    });
    t.after(() => other.dispose());
    await setSource("Text $x^2$.");
    const answer = await registry.request(editor, [0, 6]);
    assert.deepEqual(answer.range.serialize(), [
      [0, 5],
      [0, 10],
    ]);
    const first = await registry.render(answer, { autoWidth: true });
    const second = await registry.render(answer);
    t.after(() => first.dispose());
    t.after(() => second.dispose());
    const selector = '.lumine-math-inline[data-tex="x^2"] svg path';
    assert.ok(first.element.querySelector(selector));
    assert.ok(second.element.querySelector(selector));
    assert.match(first.element.textContent, /Another answer/);
    assert.notEqual(first.element.querySelector(selector), second.element.querySelector(selector));
    assert.equal(await registry.request(editor, [0, 6], { gutter: true }), null);
  });

  it("renders delimited math and balanced environments with their exact source ranges", async () => {
    for (const [source, tex, display] of [
      ["\\(x+1\\)", "x+1", false],
      ["$$x^2$$", "x^2", true],
      ["\\[\r\n\\frac{x}{y}\r\n\\]", "\\frac{x}{y}", true],
      ["\\begin{math}x+y\\end{math}", "x+y", false],
      ["\\begin{displaymath}x=y\\end{displaymath}", "x=y", true],
      ["\\begin{align*}\r\nx&=y\\\\\r\ny&=z\r\n\\end{align*}", null, true],
    ]) {
      const prefix = "A β ";
      const document = prefix + source + " end";
      await setSource(document);
      const at = (index) => editor.getBuffer().positionForCharacterIndex(index);
      const answer = await provider.getHelp(editor, at(document.indexOf("x")));
      assert.ok(answer, source);
      const range = Range.fromObject(answer.range);
      assert.equal(editor.getTextInBufferRange(range), source);
      const node = answer.contents.render();
      assert.equal(node.dataset.tex, tex ?? source);
      assert.equal(node.classList.contains("lumine-math-display"), display);
      assert.ok(node.querySelector("svg path"));
      assert.equal(node.querySelector("[data-mjx-error]"), null);
      assert.equal(await provider.getHelp(editor, range.end), null);
    }
  });

  it("keeps ordinary text, comments, incomplete, mismatched and oversized math off the worker", async (t) => {
    const render = t.mock.method(lumine.tools.math, "render");
    for (const source of [
      "ordinary x",
      "% $x$",
      "$x",
      "\\(x$",
      "\\[x$$",
      "\\begin{align}x\\end{equation}",
      "\\begin{equation}x",
      "$" + "x".repeat(4095) + "$",
      "$a % x\r\n + b$",
    ]) {
      await setSource(source);
      assert.equal(
        await provider.getHelp(editor, [0, source.indexOf("x")]),
        null,
        source.slice(0, 50),
      );
    }
    assert.equal(render.mock.callCount(), 0);
  });

  it("declines invalid TeX and bounds generated markup", async (t) => {
    await setSource("$\\frac{x}$");
    assert.equal(await provider.getHelp(editor, [0, 7]), null);
    await setSource("$x$");
    const render = t.mock.method(lumine.tools.math, "render", async () => ({
      svg: "x".repeat(512 * 1024 + 1),
    }));
    assert.equal(await provider.getHelp(editor, [0, 1]), null);
    render.mock.mockImplementation(async () => {
      throw Object.assign(new RangeError(), { code: "ERR_MATH_OUTPUT_LIMIT" });
    });
    assert.equal(await provider.getHelp(editor, [0, 1]), null);
  });

  it("skips syntax work when disabled or cancelled", async (t) => {
    const analyze = t.mock.method(editor, "analyzeSyntax");
    assert.equal(await provider.getHelp(editor, [0, 0], { signal: AbortSignal.abort() }), null);
    lumine.config.set("latex-tools.previewEquations", false);
    t.after(() => lumine.config.unset("latex-tools.previewEquations"));
    assert.equal(await provider.getHelp(editor, [0, 0]), null);
    assert.equal(analyze.mock.callCount(), 0);
  });

  it("keeps requests independent and rejects stale renders after edits and deactivation", async (t) => {
    await setSource("$x$");
    const pending = [];
    t.mock.method(lumine.tools.math, "render", (_tex, { signal }) => {
      const task = Promise.withResolvers();
      pending.push({ signal, resolve: task.resolve });
      return task.promise;
    });
    const start = () => {
      const controller = new AbortController();
      const answer = provider.getHelp(editor, [0, 1], { signal: controller.signal });
      return { answer, controller };
    };
    const complete = (index) =>
      pending[index].resolve({ svg: "<svg></svg>", display: false, kind: "math" });
    const first = start();
    await globalThis.conditionPromise(() => pending.length === 1);
    const second = start();
    await globalThis.conditionPromise(() => pending.length === 2);
    first.controller.abort();
    assert.equal(pending[0].signal.aborted, true);
    assert.equal(pending[1].signal.aborted, false);
    complete(1);
    complete(0);
    assert.ok(await second.answer);
    assert.equal(await first.answer, null);
    const edited = start();
    await globalThis.conditionPromise(() => pending.length === 3);
    await setSource("$y$");
    complete(2);
    assert.equal(await edited.answer, null);
    const retired = start();
    await globalThis.conditionPromise(() => pending.length === 4);
    await lumine.packages.deactivatePackage("latex-tools");
    assert.equal(pending[3].signal.aborted, true);
    complete(3);
    assert.equal(await retired.answer, null);
    assert.equal(await provider.getHelp(editor, [0, 1]), null);
  });
});
