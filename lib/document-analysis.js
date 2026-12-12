function allowsAutomaticBuild(filePath) {
  const editors = lumine.workspace.getTextEditorsForPath(filePath);
  const { nullGrammar } = lumine.grammars;
  return editors.length
    ? editors.every((editor) => editor.getGrammar() !== nullGrammar)
    : lumine.grammars.getGrammarScore(nullGrammar, filePath, "") <= 0;
}

function rootForDocument(main, filePath) {
  if (!allowsAutomaticBuild(filePath)) return main.commandRoots?.get(filePath) ?? filePath;
  return main.getRootFilePath(filePath) || filePath;
}

module.exports = { allowsAutomaticBuild, rootForDocument };
