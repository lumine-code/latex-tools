// This module runs beside the parser. Follow one ancestry chain and check
// bounds before reading any source, including for very large environments.
const MAX_SOURCE_UNITS = 4096;
const EQUATIONS = new Set(["inline_formula", "displayed_equation", "math_environment"]);

function environment(source, node) {
  const begin = node.childForFieldName("begin");
  const end = node.childForFieldName("end");
  if (!begin || !end) return null;
  const name = begin.childForFieldName("name")?.text;
  if (!name || name !== end.childForFieldName("name")?.text) return null;
  const body = source
    .slice(begin.endIndex - node.startIndex, end.startIndex - node.startIndex)
    .trim();
  if (!body) return null;
  // MathJax supplies the outer math mode. Retain the environment around
  // actual alignment rows so '&' and '\\' keep their TeX meaning.
  if (name === "{math}") return { tex: body, display: false };
  if (name === "{displaymath}" || name === "{displaymath*}") return { tex: body, display: true };
  return { tex: source, display: true };
}

function delimited(source, display) {
  const [open, close] = source.startsWith("$")
    ? display
      ? ["$$", "$$"]
      : ["$", "$"]
    : display
      ? ["\\[", "\\]"]
      : ["\\(", "\\)"];
  if (!source.startsWith(open) || !source.endsWith(close)) return null;
  const tex = source.slice(open.length, -close.length).trim();
  return tex ? { tex, display } : null;
}

exports.equationAtPosition = (context, position) => {
  const root = context.getRootSyntaxNode();
  if (!root) return null;
  const index = context.buffer.characterIndexForPosition(position);
  if (index < root.startIndex || index >= root.endIndex) return null;
  for (let node = root.descendantForIndex(index); node; node = node.parent) {
    // Every enclosing equation would be at least as large as this node.
    if (node.endIndex - node.startIndex > MAX_SOURCE_UNITS) return null;
    if (node.type === "line_comment" || node.type === "block_comment") return null;
    if (!EQUATIONS.has(node.type)) continue;
    if (node.hasError || node.hasChanges) return null;
    const source = context.buffer.getTextSnapshot().slice(node.startIndex, node.endIndex);
    const formula =
      node.type === "math_environment"
        ? environment(source, node)
        : delimited(source, node.type === "displayed_equation");
    if (!formula) return null;
    return {
      ...formula,
      range: [node.startPosition, node.endPosition],
    };
  }
  return null;
};
