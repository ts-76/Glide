import traverseModule, { type NodePath } from '@babel/traverse';
import * as t from '@babel/types';
import { tsxParser } from './tsx-parser.js';
import { CLASS_HELPERS } from './class-expression.js';

const traverse = (traverseModule as any).default || traverseModule;

export interface CssModuleSource {
  /** Relative import specifier, resolved from the JSX source file by the caller. */
  importPath: string;
  local: string;
  conditional: boolean;
  editable: boolean;
  reason?: string;
}

/** Find statically attributable CSS module classes in the selected JSX className. */
export function cssModuleSources(code: string, line: number, column: number): CssModuleSource[] {
  const sources = new Map<string, CssModuleSource>();
  traverse(tsxParser.parse(code), {
    JSXOpeningElement(element: NodePath<t.JSXOpeningElement>) {
      const start = element.node.loc?.start;
      if (start?.line !== line || start.column !== column - 1) return;
      const attribute = element.node.attributes.find(node =>
        t.isJSXAttribute(node) && t.isJSXIdentifier(node.name, { name: 'className' }));
      if (t.isJSXAttribute(attribute) && t.isJSXExpressionContainer(attribute.value)) {
        read(attribute.value.expression, element, false);
      }
      element.stop();
    },
  });
  return [...sources.values()];

  function read(node: t.Node | null | undefined, element: NodePath<t.JSXOpeningElement>, conditional: boolean) {
    if (!node) return;
    if (t.isMemberExpression(node) && t.isIdentifier(node.object)) {
      const binding = element.scope.getBinding(node.object.name);
      const declaration = binding?.path.parentPath;
      if (!(binding?.path.isImportDefaultSpecifier() || binding?.path.isImportNamespaceSpecifier())
          || !binding.constant || !declaration?.isImportDeclaration()
          || declaration.node.importKind === 'type') return;
      const importPath = declaration.node.source.value;
      if (!/^\.\.?\//.test(importPath) || !/\.module\.(?:css|scss)$/i.test(importPath)) return;
      const local = !node.computed && t.isIdentifier(node.property) ? node.property.name
        : node.computed && t.isStringLiteral(node.property) ? node.property.value : '';
      const editable = /^[-_\p{L}][-_\p{L}\p{N}]*$/u.test(local);
      const key = JSON.stringify([importPath, local]);
      const previous = sources.get(key);
      sources.set(key, { importPath, local, conditional: conditional && previous?.conditional !== false, editable,
        ...(!editable && { reason: 'A static CSS module class name is required.' }) });
    } else if (t.isConditionalExpression(node)) {
      read(node.consequent, element, true);
      read(node.alternate, element, true);
    } else if (t.isLogicalExpression(node)) {
      if (node.operator !== '&&') read(node.left, element, true);
      read(node.right, element, true);
    } else if (t.isTemplateLiteral(node)) {
      for (const expression of node.expressions) read(expression, element, conditional);
    } else if (t.isCallExpression(node) && t.isIdentifier(node.callee) && CLASS_HELPERS.has(node.callee.name)) {
      for (const argument of node.arguments) read(argument, element, conditional);
    } else if (t.isArrayExpression(node)) {
      for (const item of node.elements) read(item, element, conditional);
    } else if (t.isObjectExpression(node)) {
      for (const property of node.properties) {
        if (t.isObjectProperty(property) && property.computed) read(property.key, element, true);
      }
    } else if (t.isTSAsExpression(node) || t.isTSSatisfiesExpression(node) || t.isTSNonNullExpression(node)) {
      read(node.expression, element, conditional);
    }
  }
}
