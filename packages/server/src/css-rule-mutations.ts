import postcss, { type AtRule, type Declaration, type Root, type Rule } from 'postcss';

export interface CssRuleTarget {
  selector: string;
  media: string | null;
}

const cssProperty = /^(?:-[a-z]+-)?[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

// CSSOM normalizes the space after a media feature's colon. Leave strings,
// escapes and comments intact so we never identify a different condition.
function mediaKey(condition: string): string {
  return condition.trim().replace(/"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\\[\s\S]|\/\*[\s\S]*?\*\/|\s*(:)\s*/g,
    (match, colon) => colon ?? match);
}

function findRule(root: Root, target: CssRuleTarget): Rule {
  if (!target || typeof target.selector !== 'string' || !target.selector.trim() || target.selector.length > 4096
      || (target.media !== null && (typeof target.media !== 'string' || !target.media.trim() || target.media.length > 4096))) {
    throw new Error('INVALID_TARGET: Select a stylesheet rule and its media scope.');
  }
  const media = target.media === null ? null : mediaKey(target.media);
  const selector = target.selector.trim();
  const containers = media === null ? [root] : root.nodes.filter((node): node is AtRule =>
    node.type === 'atrule' && node.name.toLowerCase() === 'media' && mediaKey(node.params) === media);
  const matches = containers.flatMap(container => (container.nodes ?? []).filter((node): node is Rule =>
    node.type === 'rule' && node.selector.trim() === selector));
  if (matches.length !== 1) throw new Error(matches.length
    ? 'AMBIGUOUS_TARGET: More than one rule matches the selector and scope.'
    : 'INVALID_TARGET: The stylesheet has no matching rule in that scope.');
  return matches[0];
}

export function inspectCssRule(source: string, target: CssRuleTarget) {
  const rule = findRule(postcss.parse(source), target);
  const declarations = new Map<string, string>();
  const ambiguous = new Set<string>();
  const important = new Set<string>();
  for (const node of rule.nodes) {
    if (node.type !== 'decl') continue;
    const property = node.prop.toLowerCase();
    if (!cssProperty.test(property)) continue;
    if (declarations.has(property)) ambiguous.add(property);
    declarations.set(property, node.value);
    if (node.important) important.add(property);
  }
  return {
    declarations: Object.fromEntries([...declarations].filter(([property]) => !ambiguous.has(property))),
    important: [...important].filter(property => !ambiguous.has(property)),
  };
}

function checkDeclarationValue(property: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) {
    throw new Error('INVALID_VALUE: Enter a CSS declaration value.');
  }
  // PostCSS should parse precisely one declaration. Priority belongs to the
  // existing declaration, so a caller cannot smuggle it into the new value.
  const parsed = postcss.parse(`a{${property}:${value}}`);
  const rule = parsed.first;
  if (parsed.nodes.length !== 1 || rule?.type !== 'rule' || rule.selector !== 'a'
      || rule.nodes.length !== 1 || rule.raws.semicolon || rule.first?.type !== 'decl'
      || rule.first.prop !== property || rule.first.important || !rule.first.value.trim()) {
    throw new Error('INVALID_VALUE: Enter one CSS declaration value without a priority or semicolon.');
  }
}

function createBaseRule(root: Root, target: CssRuleTarget): Rule {
  if (target.media !== null || !/^\.[a-zA-Z_][\w-]*$/.test(target.selector) || target.selector.length > 128) {
    throw new Error('INVALID_TARGET: A new base rule requires a simple class selector.');
  }
  if (root.nodes.some(node => node.type === 'rule' && node.selector.trim() === target.selector)) {
    throw new Error('INVALID_TARGET: A base rule for this selector already exists. Select that rule.');
  }
  const rule = postcss.rule({ selector: target.selector });
  // Keep responsive declarations later in the stylesheet.
  const firstMedia = root.nodes.find(node => node.type === 'atrule' && node.name.toLowerCase() === 'media');
  if (firstMedia) root.insertBefore(firstMedia, rule);
  else root.append(rule);
  return rule;
}

export function transformCssRules(source: string, changes: unknown[]): string {
  const root = postcss.parse(source);
  for (const value of changes) {
    const change = value as CssRuleTarget & { property?: unknown; value?: unknown; moveToEnd?: unknown; createBase?: unknown };
    const property = change?.property;
    if (typeof property !== 'string' || !cssProperty.test(property) || property.length > 128) {
      throw new Error('INVALID_VALUE: A kebab-case CSS property is required.');
    }
    if (change.createBase === true && change.value === null) {
      throw new Error('INVALID_VALUE: Add a declaration to create a base rule.');
    }
    const rule = change.createBase === true ? createBaseRule(root, change) : findRule(root, change);
    if (change.moveToEnd === true && change.media !== null) {
      throw new Error('INVALID_TARGET: Choose a base CSS rule for moved declarations.');
    }
    const declarations = rule.nodes.filter((node): node is Declaration =>
      node.type === 'decl' && node.prop.toLowerCase() === property);
    if (declarations.length > 1) throw new Error('AMBIGUOUS_TARGET: The rule declares that property more than once.');
    const declaration = declarations[0];
    if (change.value === null) declaration?.remove();
    else {
      checkDeclarationValue(property, change.value);
      const value = change.value.trim();
      if (declaration) {
        if (change.moveToEnd === true) {
          if (declaration.important) {
            throw new Error('UNSUPPORTED_OPERATION: Choose a base CSS rule without an important declaration for this property.');
          }
          // Moved declarations retain their order relative to any base shorthand.
          declaration.remove();
          rule.append(declaration);
        }
        declaration.value = value;
      } else rule.append(postcss.decl({ prop: property, value }));
    }
  }
  const code = root.toString();
  postcss.parse(code);
  return code;
}
