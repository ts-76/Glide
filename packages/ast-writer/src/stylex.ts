import traverseModule, { type NodePath, type Scope, type TraverseOptions } from '@babel/traverse';
import * as t from '@babel/types';
import { parse, print } from 'recast';
import { spliceChanges } from './splice.js';
import { tsxParser } from './tsx-parser.js';

const traverse: (node: t.Node, options: TraverseOptions) => void = (traverseModule as any).default || traverseModule;

export interface StylexRef {
  variable: string;
  key: string;
  /** 1-based location of the create call, or null when no local call can be resolved. */
  createLine: number | null;
  createColumn: number | null;
  conditional: boolean;
  /** Zero-based argument position across the element's StyleX spreads. */
  order: number;
  editable: boolean;
  reason?: string;
}

export type StylexValue = string | number | { token: string };

export interface StylexPropertyValue {
  property: string;
  /** Undefined for a conditional declaration with no authored scalar default. */
  value: StylexValue | undefined;
  conditions: Record<string, StylexValue>;
}

export interface StylexCondition {
  pseudo?: string;
  media?: string;
}

function unsupported(reason: string): never {
  throw new Error(`UNSUPPORTED_OPERATION: ${reason}`);
}

function importPath(scope: Scope, identifier: t.Identifier) {
  const path = scope.getBinding(identifier.name)?.path;
  if (path?.isImportSpecifier() || path?.isImportDefaultSpecifier() || path?.isImportNamespaceSpecifier()) {
    const declaration = path.parentPath;
    if (declaration.isImportDeclaration() && declaration.node.importKind !== 'type'
      && (!path.isImportSpecifier() || path.node.importKind !== 'type')) {
      return { specifier: path.node, source: declaration.node.source.value };
    }
  }
}

function stylexMethod(callee: t.Node, scope: Scope): string | undefined {
  if (t.isIdentifier(callee)) {
    const imported = importPath(scope, callee);
    if (imported?.source === '@stylexjs/stylex' && t.isImportSpecifier(imported.specifier)) {
      const name = imported.specifier.imported;
      return t.isIdentifier(name) ? name.name : name.value;
    }
  }
  if (t.isMemberExpression(callee) && !callee.computed
    && t.isIdentifier(callee.object) && t.isIdentifier(callee.property)) {
    const imported = importPath(scope, callee.object);
    if (imported?.source === '@stylexjs/stylex'
      && (t.isImportNamespaceSpecifier(imported.specifier) || t.isImportDefaultSpecifier(imported.specifier))) {
      return callee.property.name;
    }
  }
}

function constDefinition(scope: Scope, name: string) {
  const binding = scope.getBinding(name);
  if (binding?.kind === 'const' && binding.constant && binding.path.isVariableDeclarator()
    && t.isIdentifier(binding.path.node.id, { name })) return binding.path;
}

function createCall(definition: NodePath<t.VariableDeclarator> | undefined, method: string) {
  const init = definition?.node.init;
  if (definition && t.isCallExpression(init) && stylexMethod(init.callee, definition.scope) === method) return init;
}

function staticProperties(object: t.ObjectExpression): Map<string, t.ObjectProperty> {
  const properties = new Map<string, t.ObjectProperty>();
  for (const prop of object.properties) {
    if (!t.isObjectProperty(prop) || prop.computed || prop.shorthand) {
      unsupported('StyleX objects with spreads, computed keys, shorthand, or methods cannot be edited.');
    }
    const key = t.isIdentifier(prop.key) ? prop.key.name : t.isStringLiteral(prop.key) ? prop.key.value : undefined;
    if (key === undefined || properties.has(key) || key === '__proto__') {
      unsupported('StyleX object keys must be unique static names.');
    }
    properties.set(key, prop);
  }
  return properties;
}

function styleObject(call: t.CallExpression, key: string) {
  const definitions = call.arguments[0];
  if (!t.isObjectExpression(definitions) || call.arguments.length !== 1) {
    unsupported('StyleX create must receive a single local object literal.');
  }
  const style = staticProperties(definitions).get(key)?.value;
  if (!t.isObjectExpression(style)) unsupported('The selected StyleX key must define a static object.');
  staticProperties(style);
  return style;
}

function sourceRef(node: t.Node, scope: Scope, order: number, conditional: boolean, reason?: string): StylexRef {
  const member = t.isCallExpression(node) || t.isOptionalCallExpression(node) ? node.callee : node;
  const isMember = t.isMemberExpression(member) || t.isOptionalMemberExpression(member);
  const variable = isMember && t.isIdentifier(member.object) ? member.object.name
    : t.isIdentifier(member) ? member.name : '';
  const key = isMember && !member.computed && t.isIdentifier(member.property) ? member.property.name : '';
  const definition = variable ? constDefinition(scope, variable) : undefined;
  const call = createCall(definition, 'create');
  const location = call?.loc?.start;
  const ref = {
    variable, key, order, conditional,
    createLine: location?.line ?? null,
    createColumn: location ? location.column + 1 : null,
  };

  if (!reason) {
    if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) reason = 'Function styles cannot be edited.';
    else if (isMember && member.computed) reason = 'Computed StyleX keys cannot be edited.';
    else if (!variable || !key || !t.isMemberExpression(member)) reason = 'The StyleX argument is not a static style reference.';
    else if (!call) reason = 'The StyleX style must come from a same-file const initialized by create.';
    else {
      try {
        styleObject(call, key);
      } catch (error) {
        reason = (error as Error).message.replace(/^UNSUPPORTED_OPERATION: /, '');
      }
    }
  }
  return reason ? { ...ref, editable: false, reason } : { ...ref, editable: true };
}

function collectArgument(
  node: t.Node, scope: Scope, order: number, refs: StylexRef[], conditional = false, reason?: string,
): void {
  if (t.isNullLiteral(node) || t.isBooleanLiteral(node, { value: false })) return;
  if (t.isConditionalExpression(node)) {
    const why = reason ?? 'Conditional StyleX arguments cannot be edited.';
    collectArgument(node.consequent, scope, order, refs, true, why);
    collectArgument(node.alternate, scope, order, refs, true, why);
  } else if (t.isLogicalExpression(node)) {
    const why = reason ?? 'Conditional StyleX arguments cannot be edited.';
    if (node.operator !== '&&') collectArgument(node.left, scope, order, refs, true, why);
    collectArgument(node.right, scope, order, refs, true, why);
  } else if (t.isArrayExpression(node)) {
    const why = reason ?? 'StyleX array arguments cannot be edited.';
    const start = refs.length;
    for (const element of node.elements) {
      if (element) collectArgument(element, scope, order, refs, conditional, why);
    }
    if (refs.length === start) refs.push(sourceRef(node, scope, order, conditional, why));
  } else {
    refs.push(sourceRef(node, scope, order, conditional, reason));
  }
}

export function stylexSources(code: string, line: number, column: number): StylexRef[] {
  // Use the untouched input for source coordinates, since Recast expands leading tabs.
  const ast = tsxParser.parse(code);
  const refs: StylexRef[] = [];
  traverse(ast, {
    JSXOpeningElement(path) {
      const start = path.node.loc?.start;
      if (start?.line !== line || start.column + 1 !== column) return;
      let order = 0;
      for (const attr of path.node.attributes) {
        if (!t.isJSXSpreadAttribute(attr) || !t.isCallExpression(attr.argument)) continue;
        const method = stylexMethod(attr.argument.callee, path.scope);
        if (method !== 'props' && method !== 'attrs') continue;
        for (const argument of attr.argument.arguments) collectArgument(argument, path.scope, order++, refs);
      }
      path.stop();
    },
  });
  return refs;
}

function resolveStyle(ast: t.Node, ref: StylexRef, readOnly = false) {
  let found: { object: t.ObjectExpression; scope: Scope } | undefined;
  traverse(ast, {
    VariableDeclarator(path) {
      if (!t.isIdentifier(path.node.id, { name: ref.variable })
        || constDefinition(path.scope, ref.variable)?.node !== path.node) return;
      const call = createCall(path, 'create');
      const loc = call?.loc;
      if (!call || !loc || loc.start.line !== ref.createLine) return;
      // Recast's Lines retains the raw indentation alongside the expanded column.
      const lines = (loc as t.SourceLocation & {
        lines?: { getLineLength(line: number): number; toString(): string };
      }).lines;
      const offset = lines ? lines.getLineLength(loc.start.line)
        - lines.toString().split('\n')[loc.start.line - 1].length : 0;
      if (loc.start.column - offset + 1 !== ref.createColumn) return;
      try {
        found = { object: styleObject(call, ref.key), scope: path.scope };
      } catch (error) {
        if (!readOnly) throw error;
      }
      path.stop();
    },
  });
  return found;
}

function numericValue(node: t.Node) {
  if (t.isNumericLiteral(node)) return node.value;
  if (t.isUnaryExpression(node, { operator: '-' }) && t.isNumericLiteral(node.argument)) return -node.argument.value;
}

function tokenValue(node: t.Node, scope: Scope): { token: string } | undefined {
  if (!t.isMemberExpression(node) || node.computed || !t.isIdentifier(node.object) || !t.isIdentifier(node.property)) return;
  const imported = importPath(scope, node.object);
  if (createCall(constDefinition(scope, node.object.name), 'defineVars')
    || (imported && /\.stylex(?:\.[cm]?[jt]sx?)?$/.test(imported.source))) {
    return { token: `${node.object.name}.${node.property.name}` };
  }
}

function readValue(node: t.Node, scope: Scope): StylexValue | undefined {
  if (t.isStringLiteral(node)) return node.value;
  return numericValue(node) ?? tokenValue(node, scope);
}

function readConditions(object: t.ObjectExpression, scope: Scope, prefix: string[] = []): [string, StylexValue][] {
  return [...staticProperties(object)].flatMap(([key, prop]) => {
    const path = key === 'default' && prefix.length ? prefix : [...prefix, key];
    if (t.isObjectExpression(prop.value)) return readConditions(prop.value, scope, path);
    const value = readValue(prop.value, scope);
    return value === undefined ? [] : [[path.join(' > '), value]];
  });
}

export function stylexPropertyValues(code: string, ref: StylexRef): StylexPropertyValue[] {
  const target = resolveStyle(tsxParser.parse(code), ref, true);
  if (!target) return [];
  const { object, scope } = target;
  return [...staticProperties(object)].flatMap(([property, prop]) => {
    if (t.isObjectExpression(prop.value)) {
      let conditions: Record<string, StylexValue>;
      try {
        conditions = Object.fromEntries(readConditions(prop.value, scope));
      } catch {
        return [];
      }
      return Object.keys(conditions).length ? [{ property, value: conditions.default, conditions }] : [];
    }
    const value = readValue(prop.value, scope);
    return value === undefined ? [] : [{ property, value, conditions: {} }];
  });
}

function conditionKeys(condition?: StylexCondition): string[] {
  let media = condition?.media?.trim();
  let pseudo = condition?.pseudo?.trim();
  if (media && !media.startsWith('@')) media = `@media ${media}`;
  if (pseudo && !pseudo.startsWith(':')) pseudo = `:${pseudo}`;
  if (media && !/^@media\s+\S/.test(media)) unsupported('Expected a StyleX media query.');
  if (pseudo && !/^:[\w-]/.test(pseudo)) unsupported('Expected a StyleX pseudo-class.');
  return [media, pseudo].filter((key): key is string => !!key);
}

function propertyNode(key: string, value: t.Expression) {
  return t.objectProperty(t.isValidIdentifier(key, false) ? t.identifier(key) : t.stringLiteral(key), value);
}

function literal(value: string, previous?: t.Node): t.Expression {
  // Preserve numeric authoring for edits of numeric leaves, including px input.
  // New declarations and existing string leaves keep the incoming CSS string.
  if (previous && numericValue(previous) !== undefined && /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:px)?$/.test(value)) {
    const number = Number(value.replace(/px$/, ''));
    if (Number.isFinite(number)) return number < 0 ? t.unaryExpression('-', t.numericLiteral(-number)) : t.numericLiteral(number);
  }
  return t.stringLiteral(value);
}

function assertEditableValue(node: t.Node, scope: Scope): void {
  if (t.isObjectExpression(node)) {
    for (const prop of staticProperties(node).values()) assertEditableValue(prop.value, scope);
  } else if (tokenValue(node, scope)) {
    unsupported('StyleX token references are read-only.');
  } else if (!t.isStringLiteral(node) && !t.isNullLiteral(node) && numericValue(node) === undefined) {
    unsupported('StyleX values must be string, number, or null literals.');
  }
}

function editValue(
  existing: t.Expression | undefined, keys: string[], value: string | null,
): t.Expression | undefined {
  if (!keys.length && !t.isObjectExpression(existing)) {
    if (value === null) return undefined;
    const next = literal(value, existing);
    if (t.isStringLiteral(existing) && t.isStringLiteral(next)) {
      existing.value = next.value;
      return existing;
    }
    if (existing && numericValue(existing) !== undefined && numericValue(existing) === numericValue(next)) return existing;
    return next;
  }
  if (value === null && !t.isObjectExpression(existing)) return existing;

  const object = t.isObjectExpression(existing) ? existing
    : t.objectExpression([propertyNode('default', existing ?? t.nullLiteral())]);
  const [key = 'default', ...children] = keys;
  const properties = staticProperties(object);
  const prop = properties.get(key);
  const previous = prop?.value as t.Expression | undefined;
  const next = editValue(previous, children, value);
  if (!next && !prop) return existing;
  if (next) {
    if (prop) prop.value = next;
    else object.properties.push(propertyNode(key, next));
  } else if (key === 'default') {
    // StyleX requires a default entry while named conditions remain.
    prop!.value = t.nullLiteral();
  } else {
    object.properties.splice(object.properties.indexOf(prop!), 1);
  }
  const fallback = properties.get('default');
  if (object.properties.length === 1 && fallback) {
    return t.isNullLiteral(fallback.value) ? undefined : fallback.value as t.Expression;
  }
  if (!fallback) object.properties.unshift(propertyNode('default', t.nullLiteral()));
  return object;
}

function editableStyle(ast: t.Node, ref: StylexRef) {
  if (!ref.editable || ref.conditional) unsupported(ref.reason ?? 'The StyleX reference is read-only.');
  return resolveStyle(ast, ref) ?? unsupported('The referenced StyleX style no longer exists.');
}

function editStyle(
  { object, scope }: { object: t.ObjectExpression; scope: Scope },
  property: string,
  value: string | null,
  condition?: StylexCondition,
): void {
  if (property === '__proto__' || !/^(?:[a-zA-Z][\w]*|--[\w-]+)$/.test(property)) unsupported('Expected a camelCase StyleX property name.');
  const keys = conditionKeys(condition);
  const prop = staticProperties(object).get(property);
  if (prop) assertEditableValue(prop.value, scope);
  if (value === null && !keys.length) {
    if (prop) object.properties.splice(object.properties.indexOf(prop), 1);
    return;
  }

  const next = editValue(prop?.value as t.Expression | undefined, keys, value);
  if (next) {
    if (prop) prop.value = next;
    else object.properties.push(propertyNode(property, next));
  } else if (prop) {
    object.properties.splice(object.properties.indexOf(prop), 1);
  }
}

export function mutateStylex(
  ast: t.Node, ref: StylexRef, property: string, value: string | null, condition?: StylexCondition,
): void {
  editStyle(editableStyle(ast, ref), property, value, condition);
}

function printAt(node: t.Node, code: string, start: number): string {
  const indent = /^[\t ]*/.exec(code.slice(code.lastIndexOf('\n', start - 1) + 1, start))![0];
  const lineTerminator = code.includes('\r\n') ? '\r\n' : '\n';
  return print(node, { lineTerminator, useTabs: indent.includes('\t') }).code
    .split(lineTerminator)
    .map((line, index) => index && line ? indent + line : line)
    .join(lineTerminator);
}

export function updateStylexSource(
  code: string, ref: StylexRef, styles: Record<string, string | null>, condition?: StylexCondition,
): string {
  const ast = parse(code, { parser: tsxParser }) as t.File;
  const target = editableStyle(ast, ref);
  for (const [property, value] of Object.entries(styles)) editStyle(target, property, value, condition);

  const spliced = spliceChanges(code, ast, source => tsxParser.parse(source));
  if (spliced !== null) return spliced;

  // Let the shared splicer place complex values (for example, a new condition
  // object wrapping an original node), then substitute their Recast output.
  const properties = staticProperties(target.object);
  const replacements = new Map<string, t.ObjectProperty['value']>();
  let prefix = '__glide_stylex_value_';
  while (code.includes(prefix)) prefix += '_';
  for (const key of Object.keys(styles)) {
    const prop = properties.get(key);
    if (!prop) continue;
    const marker = prefix + replacements.size;
    replacements.set(marker, prop.value);
    prop.value = t.stringLiteral(marker);
  }
  const skeleton = spliceChanges(code, ast, source => tsxParser.parse(source));
  let output: string;
  if (skeleton !== null) {
    output = skeleton.replace(new RegExp(`(["'])${prefix}(\\d+)\\1`, 'g'), (match, _quote, index, offset) => {
      const node = replacements.get(prefix + index);
      return node ? printAt(node, skeleton, offset) : match;
    });
  } else {
    // Commented list edits can require Recast to reprint the selected object.
    let index = 0;
    for (const key of Object.keys(styles)) {
      const prop = properties.get(key);
      if (prop) prop.value = replacements.get(prefix + index++)!;
    }
    const original = editableStyle(tsxParser.parse(code), ref).object;
    output = code.slice(0, original.start!) + printAt(target.object, code, original.start!) + code.slice(original.end!);
  }
  tsxParser.parse(output);
  return output;
}
