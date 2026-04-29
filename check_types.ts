import * as ts from "typescript";

// Parse a file
const fileNames = ["node_modules/@google/genai/dist/index.d.ts"];

const program = ts.createProgram(fileNames, {
  target: ts.ScriptTarget.ES5,
  module: ts.ModuleKind.CommonJS
});
const checker = program.getTypeChecker();

for (const sourceFile of program.getSourceFiles()) {
  if (!sourceFile.isDeclarationFile) {
    continue;
  }
  ts.forEachChild(sourceFile, visit);
}

function visit(node: ts.Node) {
  if (ts.isInterfaceDeclaration(node)) {
    if (node.name.text === 'LiveSendRealtimeInputParameters' || node.name.text === 'LiveConnectParameters') {
      console.log(node.name.text);
      for (const member of node.members) {
         if (ts.isPropertySignature(member)) {
            console.log("  ", member.name.getText(), ":", member.type?.getText());
         }
      }
    }
  }
}
