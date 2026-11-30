import postcss, { type AtRule, type Declaration, type Root, type Rule } from 'postcss';
import * as scss from 'postcss-scss';
import { baseStyleSelector, styleStates } from '@srivarsank/core';

export const editableStylesheet = /\.(?:css|scss)$/i;
const sassIndentation = /\.sass$/i;

export function parseStylesheet(source: string, file: string): Root {
  if (sassIndentation.test(file)) {
    throw new Error('UNSUPPORTED_OPERATION: Indented .sass syntax is read-only. Use .scss for Sass rule edits.');
  }
  return /\.scss$/i.test(file) ? scss.parse(source) : postcss.parse(source);
}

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

type RuleContainer = Rule | AtRule;

const unsupportedSass = /^(?:mixin|include|extend|each|for|while|if|else|at-root|content)$/i;
// A rule that includes a mixin or extends a placeholder is still authored: its own declarations stay editable,
// and a declaration appended after the @include wins over the mixin's output.
const generatingSass = /^(?:each|for|while|if|else|at-root|content)$/i;
const unsupportedSelector = /#\{|(^|[^\\\w-])%[\w-]|:global\b/;
const quotedToken = /"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\\[\s\S]/g;
const protectedSelector = `${quotedToken.source}|\\[[^\\]]*\\]`;
const maxSelectors = 256;

function selectorKey(selector: string): string {
  return selector.trim().replace(new RegExp(`${protectedSelector}|\\s*([,>+~])\\s*|\\s+`, 'g'),
    (match, punctuation) => punctuation ?? (/^\s+$/.test(match) ? ' ' : match));
}

function nestedSelectors(parents: string[], selector: string): string[] {
  const children = postcss.list.comma(selector);
  if (Math.max(1, parents.length) * children.length > maxSelectors) {
    throw new Error('UNSUPPORTED_OPERATION: The SCSS selector list is too large to resolve.');
  }
  if (!parents.length) return children;
  return parents.flatMap(parent => children.map(child => {
    let hasParent = false;
    const replaced = child.replace(new RegExp(`${protectedSelector}|(&)`, 'g'), (match, ampersand) => {
      if (!ampersand) return match;
      hasParent = true;
      return parent;
    });
    return hasParent ? replaced : `${parent} ${child}`;
  }));
}

function moduleSelector(selector: string): string {
  // CSS Modules strip these wrappers when constructing a browser selector. The
  // inspection target carries local names and the rule stays read-only if global.
  return selector.replace(/:(?:local|global)\(([^()]*)\)|:(?:local|global)\s+/g, '$1');
}

function collectRules(root: Root, targetSelector: string, file: string) {
  const isScss = /\.scss$/i.test(file);
  const isModule = /\.module\.(?:css|scss)$/i.test(file);
  const selector = selectorKey(targetSelector);
  const matches: { container: RuleContainer; media: string | null; readOnly: boolean }[] = [];
  let hasDynamicSass = false;

  function add(container: RuleContainer, selectors: string[], condition: string | null, readOnly: boolean) {
    if (selectorKey(selectors.join(', ')) === selector) {
      matches.push({ container, media: condition, readOnly });
    }
  }

  function visit(container: Root | RuleContainer, parents: string[], condition: string | null, readOnly: boolean) {
    for (const node of container.nodes ?? []) {
      if (node.type === 'rule') {
        const unsafe = readOnly || ((isScss || isModule) && unsupportedSelector.test(node.selector));
        hasDynamicSass ||= isScss && /#\{|%[\w-]/.test(node.selector);
        const local = isModule ? moduleSelector(node.selector) : node.selector;
        const selectors = isScss ? nestedSelectors(parents, local) : [local];
        const generatedDeclarations = isScss && node.nodes.some(child =>
          (child.type === 'atrule' && generatingSass.test(child.name))
          || (child.type === 'decl' && child.prop.includes('#{')));
        add(node, selectors, condition, unsafe || generatedDeclarations);
        if (isScss) visit(node, selectors, condition, unsafe);
      } else if (node.type === 'atrule') {
        if (isScss && (unsupportedSass.test(node.name) || /#\{|\$/.test(node.params))) hasDynamicSass = true;
        if (node.name.toLowerCase() !== 'media' || (!isScss && condition !== null)) continue;
        const scope = node.params.trim();
        const combined = condition === null ? scope : `${condition} and ${scope}`;
        const unsafe = readOnly || (isScss && (/#\{|\$/.test(scope)
          || (condition !== null && !/^\([^,]+\)$/.test(scope))
          || (condition !== null && !/^\([^,]+\)$/.test(condition))));
        const generatedDeclarations = node.nodes?.some(child =>
          (child.type === 'atrule' && generatingSass.test(child.name))
          || (child.type === 'decl' && child.prop.includes('#{')));
        const hasDirectDeclarations = node.nodes?.some(child => child.type === 'decl' && !child.prop.startsWith('$'));
        const isLeaf = node.nodes?.every(child => child.type === 'comment' || child.type === 'decl');
        if (isScss && parents.length && (hasDirectDeclarations || isLeaf || generatedDeclarations)) {
          add(node, parents, combined, unsafe || !!generatedDeclarations);
        }
        visit(node, parents, combined, unsafe);
      }
    }
  }

  visit(root, [], null, false);
  return { matches, hasDynamicSass };
}

function mediaScope(media: string | null) {
  return media === null ? null : mediaKey(media);
}

export function listCssModuleRules(source: string, selector: string, file: string): { media: string | null }[] {
  const { matches } = collectRules(parseStylesheet(source, file), selector, file);
  const scopes = new Map<string | null, (typeof matches)[number][]>();
  for (const match of matches) {
    const key = mediaScope(match.media);
    const entries = scopes.get(key) ?? [];
    entries.push(match);
    scopes.set(key, entries);
  }
  return [...scopes.values()].flatMap(entries =>
    entries.length === 1 && !entries[0].readOnly && (entries[0].media === null || !!entries[0].media && entries[0].media.length <= 4096)
      ? [{ media: entries[0].media }] : []);
}

/** Compounds authored by Glide can be mapped back from the compiled module classes. */
export function listModuleCompoundSelectors(source: string, file: string, classes: string[]): string[] {
  const output = new Set<string>();
  const names = new Set(classes);
  parseStylesheet(source, file).walkRules(rule => {
    const selector = rule.selector.trim();
    if (/^((?:\.[a-z_][\w-]*){2,})(?::[\w-]+)?$/i.test(selector)
      && baseStyleSelector(selector).slice(1).split('.').every(name => names.has(name))) output.add(selector);
  });
  return [...output];
}

/**
 * Add a declaration after the rule's own declarations. Sass deprecates declarations after nested rules,
 * so in a rule with nested blocks the new one goes before the first of them.
 */
function appendDeclaration(rule: RuleContainer, declaration: Declaration) {
  const nodes = rule.nodes ?? [];
  const firstBlock = nodes.findIndex(node => node.type === 'rule' || (node.type === 'atrule' && !!node.nodes));
  const before = firstBlock < 0 ? -1 : nodes.slice(0, firstBlock).reverse().findIndex(node => node.type === 'decl' || node.type === 'atrule');
  if (firstBlock < 0) rule.append(declaration);
  else if (before < 0) rule.insertBefore(nodes[firstBlock], declaration);
  else rule.insertAfter(nodes[firstBlock - 1 - before], declaration);
}

function findRule(root: Root, target: CssRuleTarget, file: string): RuleContainer {
  if (!target || typeof target.selector !== 'string' || !target.selector.trim() || target.selector.length > 4096
      || (target.media !== null && (typeof target.media !== 'string' || !target.media.trim() || target.media.length > 4096))) {
    throw new Error('INVALID_TARGET: Select a stylesheet rule and its media scope.');
  }
  if (/\.module\.(?:css|scss)$/i.test(file) && /:global\b/.test(target.selector)) {
    throw new Error('UNSUPPORTED_OPERATION: CSS Modules :global rules are read-only.');
  }
  const all = collectRules(root, target.selector, file);
  const media = mediaScope(target.media);
  const matches = all.matches.filter(match => mediaScope(match.media) === media);
  if (matches.length > 1) throw new Error('AMBIGUOUS_TARGET: More than one rule matches the selector and scope.');
  if (matches[0]?.readOnly || (!matches.length && all.hasDynamicSass)) {
    throw new Error('UNSUPPORTED_OPERATION: Rules generated by Sass mixins, @extend, control flow, interpolation, or placeholders, and CSS Modules :global rules, are read-only.');
  }
  if (!matches.length) {
    // The CSSOM can contain generated rules from Tailwind, StyleX or a
    // preprocessor. The caller must omit this candidate from authoring targets.
    throw new Error('GENERATED_RULE: No authored rule matches this selector and scope.');
  }
  return matches[0].container;
}

// CSS calls retain their authored value in Sass. Unknown and namespaced calls
// are treated conservatively since a local or loaded Sass function may own them.
const cssFunctions = new Set(`var env calc min max clamp round mod rem sin cos tan asin acos atan atan2
  pow sqrt hypot log exp abs sign rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix light-dark
  url image image-set cross-fade element linear-gradient radial-gradient conic-gradient
  repeating-linear-gradient repeating-radial-gradient repeating-conic-gradient
  matrix matrix3d translate translatex translatey translatez translate3d scale scalex scaley scalez scale3d
  rotate rotatex rotatey rotatez rotate3d skew skewx skewy perspective blur brightness contrast
  drop-shadow grayscale hue-rotate invert opacity saturate sepia inset circle ellipse polygon path
  rect xywh shape repeat minmax fit-content cubic-bezier steps counter counters attr format local`.split(/\s+/));

function sassValueReason(value: string, functions: Set<string>): string | undefined {
  if (/#\{/.test(value)) return 'Sass interpolation is read-only.';
  const tokens = value.replace(quotedToken, '');
  const variable = tokens.match(/\$[\w-]+/);
  if (variable) return `Sass variable ${variable[0]} is read-only.`;
  const calls = tokens.matchAll(/([\w.-]+)\(/g);
  for (const [, name] of calls) {
    if (!cssFunctions.has(name.toLowerCase()) || functions.has(name.replace(/_/g, '-'))) {
      return `Sass or unrecognized function ${name}() is read-only.`;
    }
  }
}

function sassFunctions(root: Root, file: string): Set<string> | undefined {
  if (!/\.scss$/i.test(file)) return;
  const names = new Set<string>();
  root.walkAtRules('function', rule => {
    const name = rule.params.match(/^[\w-]+/)?.[0];
    if (name) names.add(name.replace(/_/g, '-'));
  });
  return names;
}

export function workspaceClassDeclarations(root: Root, selector: string, file: string) {
  const declarations = new Map<string, Declaration>();
  for (const { media, container, readOnly } of collectRules(root, selector, file).matches) {
    if (media !== null || readOnly) continue;
    for (const node of container.nodes ?? []) {
      if (node.type === 'decl' && (!declarations.get(node.prop)?.important || node.important)) declarations.set(node.prop, node);
    }
  }
  return [...declarations.values()];
}

export function inspectCssRule(source: string, target: CssRuleTarget, file = 'style.css') {
  const root = parseStylesheet(source, file);
  const rule = findRule(root, target, file);
  const functions = sassFunctions(root, file);
  const readOnly: Record<string, string> = Object.create(null);
  const declarations = new Map<string, string>();
  const ambiguous = new Set<string>();
  const important = new Set<string>();
  for (const node of rule.nodes ?? []) {
    if (node.type !== 'decl') continue;
    const property = node.prop.toLowerCase();
    if (!cssProperty.test(property)) continue;
    if (declarations.has(property)) ambiguous.add(property);
    declarations.set(property, node.value);
    const reason = functions && sassValueReason(node.value, functions);
    if (reason) readOnly[property] = reason;
    if (node.important) important.add(property);
  }
  return {
    ruleOffset: rule.source?.start?.offset,
    declarations: Object.fromEntries([...declarations].filter(([property]) => !ambiguous.has(property))),
    important: [...important],
    ...(Object.keys(readOnly).length && {
      readOnly: Object.fromEntries(Object.entries(readOnly).filter(([property]) => !ambiguous.has(property))),
    }),
  };
}

/** Top-level insertion positions used by createRule. */
export function stylesheetInsertionOffsets(root: Root) {
  const media = root.nodes.filter(node => node.type === 'atrule' && node.name.toLowerCase() === 'media');
  return {
    base: media[0]?.source?.start?.offset ?? Number.MAX_SAFE_INTEGER,
    media: media.flatMap(node => node.type === 'atrule' && node.source?.end?.offset !== undefined
      ? [{ condition: node.params, offset: node.source.end.offset }] : []),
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

const newSelector = new RegExp(`^((?:\\.[a-zA-Z_][\\w-]*)+)(?::(?:${styleStates.join('|')}))?$`);

export function isTailwindEntry(root: Root): boolean {
  return root.nodes.some(node => node.type === 'atrule' && (node.name === 'tailwind'
    || (node.name === 'import' && /^(['"])tailwindcss(?:[\/'"])/.test(node.params))));
}

export function stylesheetClassNames(root: Root, file: string): Set<string> {
  const names = new Set<string>();
  const nested = /\.scss$/i.test(file);
  const classSelector = /"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\[(?:[^\]\\]|\\[\s\S])*\]|\\[\s\S]|\.((?:[\w\u0080-\uFFFF-]|\\(?:[a-f\d]{1,6}\s?|[^\r\n\f]))+)/gi;
  root.walkRules(rule => {
    let selectors = postcss.list.comma(rule.selector);
    if (nested && rule.selector.includes('&')) {
      const ancestors: string[] = [];
      for (let parent = rule.parent; parent?.type && parent.type !== 'root'; parent = parent.parent) {
        if (parent.type === 'rule') ancestors.unshift(parent.selector);
      }
      try { selectors = [...ancestors, rule.selector].reduce(nestedSelectors, [] as string[]); }
      catch { /* Keep authored tokens when the expanded list is too large. */ }
    }
    for (const selector of selectors) {
      for (const [, name] of selector.matchAll(classSelector)) {
        if (name) names.add(name.replace(/\\(?:([a-f\d]{1,6})\s?|([\s\S]))/gi,
          (_, hex: string | undefined, escaped: string) => hex ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)) : escaped));
      }
    }
  });
  return names;
}

function createRule(root: Root, target: CssRuleTarget, file: string, baseOf?: CssRuleTarget): Rule {
  const selector = typeof target.selector === 'string' && newSelector.exec(target.selector);
  const derived = baseOf && typeof baseOf.selector === 'string' && baseOf.selector.length <= 4096
    && (baseOf.media !== null || baseOf.selector !== target.selector) && baseStyleSelector(baseOf.selector) === target.selector;
  if (derived) findRule(root, baseOf, file);
  if ((!derived && (!selector || target.selector.length > 256)) || (target.media !== null && !selector)) {
    throw new Error('INVALID_TARGET: A new rule requires a simple class selector or a supported class state.');
  }
  if (target.media !== null && typeof target.media !== 'string') throw new Error('INVALID_TARGET: Choose a valid media scope.');
  if (collectRules(root, target.selector, file).matches.some(match => mediaScope(match.media) === mediaScope(target.media))
    || (target.media === null && root.nodes.some(node => node.type === 'rule' && node.selector.trim() === target.selector))) {
    throw new Error('INVALID_TARGET: A base rule for this selector already exists. Select that rule.');
  }
  const rule = postcss.rule({ selector: target.selector });
  if (target.media !== null) {
    if (typeof target.media !== 'string' || target.media.length > 4096
      || !target.media.trim() || /[{};\\]/.test(target.media)) {
      throw new Error('INVALID_TARGET: Choose a valid media scope.');
    }
    const params = target.media.replace(/^@media\s*/i, '').trim();
    const media = root.nodes.filter(node => node.type === 'atrule' && node.name.toLowerCase() === 'media'
      && mediaScope(node.params) === mediaScope(params)).at(-1);
    if (media?.type === 'atrule') media.append(rule);
    else {
      const scope = postcss.atRule({ name: 'media', params, nodes: [rule] });
      // Validate serialization before attaching an at-rule built from a protocol string.
      const parsed = postcss.parse(scope.toString());
      if (parsed.nodes.length !== 1 || parsed.first?.type !== 'atrule' || parsed.first.params !== params
        || parsed.first.nodes?.length !== 1) throw new Error('INVALID_TARGET: Choose a valid media scope.');
      root.append(scope);
    }
    return rule;
  }
  const base = selector && target.selector !== selector[1] && root.nodes.find(node =>
    node.type === 'rule' && node.selector.trim() === selector[1]);
  // Keep responsive declarations later in the stylesheet.
  const firstMedia = root.nodes.find(node => node.type === 'atrule' && node.name.toLowerCase() === 'media');
  if (base) root.insertAfter(base, rule);
  else if (firstMedia) root.insertBefore(firstMedia, rule);
  else root.append(rule);
  return rule;
}

export function transformCssRules(source: string, changes: unknown[], file = 'style.css'): string {
  const root = parseStylesheet(source, file);
  const functions = sassFunctions(root, file);
  const tailwind = isTailwindEntry(root);
  for (const value of changes) {
    const change = value as CssRuleTarget & { property?: unknown; value?: unknown; moveToEnd?: unknown; important?: unknown; createBase?: unknown; createScoped?: unknown; baseOf?: CssRuleTarget };
    const property = change?.property;
    if (typeof property !== 'string' || !cssProperty.test(property) || property.length > 128) {
      throw new Error('INVALID_VALUE: A kebab-case CSS property is required.');
    }
    const create = change.createBase === true || change.createScoped === true;
    if (create && (change.media === null ? change.createScoped === true : change.createBase === true)) {
      throw new Error('INVALID_TARGET: Choose whether to create a base or media rule.');
    }
    if (create && change.value === null) {
      throw new Error('INVALID_VALUE: Add a declaration to create a base rule.');
    }
    if (create && (tailwind || /(?:^|\.)x[a-z0-9]{5,}(?=[.:]|$)/i.test(change.selector))) {
      throw new Error('GENERATED_RULE: A generated CSS selector cannot become an authored rule.');
    }
    const rule = create ? createRule(root, change, file, change.baseOf) : findRule(root, change, file);
    const declarations = (rule.nodes ?? []).filter((node): node is Declaration =>
      node.type === 'decl' && node.prop.toLowerCase() === property);
    if (declarations.length > 1) throw new Error('AMBIGUOUS_TARGET: The rule declares that property more than once.');
    const declaration = declarations[0];
    if (functions) {
      const reason = (declaration && sassValueReason(declaration.value, functions))
        || (typeof change.value === 'string' && sassValueReason(change.value, functions));
      if (reason) throw new Error(`UNSUPPORTED_OPERATION: ${reason}`);
    }
    if (change.value === null) declaration?.remove();
    else {
      checkDeclarationValue(property, change.value);
      const value = change.value.trim();
      if (declaration) {
        if (change.moveToEnd === true) {
          if (declaration.important) {
            throw new Error('UNSUPPORTED_OPERATION: Choose a CSS rule without an important declaration for this property.');
          }
          // Moved declarations retain their order relative to any base shorthand.
          declaration.remove();
          rule.append(declaration);
        }
        declaration.value = value;
        if (change.important === true) declaration.important = true;
      } else appendDeclaration(rule, postcss.decl({ prop: property, value, important: change.important === true }));
    }
  }
  const code = functions ? root.toString(scss.stringify) : root.toString();
  parseStylesheet(code, file);
  return code;
}
