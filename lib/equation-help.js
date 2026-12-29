const MAX_SVG_UNITS = 512 * 1024;

exports.getHelp = async (editor, position, signal) => {
  const buffer = editor.getBuffer();
  const revision = buffer.getTextRevision();
  const grammar = editor.getGrammar();
  const current = () =>
    !signal.aborted &&
    !editor.isDestroyed() &&
    editor.getBuffer() === buffer &&
    buffer.getTextRevision() === revision &&
    editor.getGrammar() === grammar &&
    lumine.config.get("latex-tools.previewEquations");

  try {
    const equation = await editor.analyzeSyntax(
      require.resolve("./equation-analysis"),
      "equationAtPosition",
      position,
      { signal },
    );
    if (!equation || !current()) return null;
    const { tex, display, range } = equation;
    const run = await lumine.tools.math.render(tex, { display, signal });
    if (
      !current() ||
      !run.svg ||
      run.svg.length > MAX_SVG_UNITS ||
      run.svg.includes("data-mjx-error")
    )
      return null;
    return {
      range,
      contents: {
        render: () => lumine.tools.math.createElement(run),
      },
    };
  } catch (error) {
    if (!current() || error.code === "ERR_MATH_OUTPUT_LIMIT") return null;
    throw error;
  }
};
