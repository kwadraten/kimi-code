import { parseSync } from 'oxc-parser';

function isTypeOnlyStatement(statement) {
  if (statement.type === 'ImportDeclaration') {
    if (statement.importKind === 'type') return true;
    const specifiers = statement.specifiers ?? [];
    return specifiers.length > 0 && specifiers.every((s) => s.type === 'ImportSpecifier' && s.importKind === 'type');
  }
  if (statement.type === 'ExportNamedDeclaration') {
    if (statement.exportKind === 'type') return true;
    const specifiers = statement.specifiers ?? [];
    return specifiers.length > 0 && specifiers.every((s) => s.exportKind === 'type');
  }
  if (statement.type === 'ExportAllDeclaration') {
    return statement.exportKind === 'type';
  }
  return false;
}

export function extractImports(file, text) {
  const imports = [];
  const visit = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (
      (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') &&
      typeof node.source?.value === 'string'
    ) {
      imports.push({ specifier: node.source.value, typeOnly: isTypeOnlyStatement(node) });
      return;
    }
    if (node.type === 'ImportExpression' && typeof node.source?.value === 'string') {
      imports.push({ specifier: node.source.value, typeOnly: false });
      return;
    }
    for (const value of Object.values(node)) {
      if (value !== null && typeof value === 'object') visit(value);
    }
  };
  const { program, errors } = parseSync(file, text);
  if (errors.length > 0) throw new Error(`${file}: ${errors[0].message}`);
  visit(program.body);
  return imports;
}
