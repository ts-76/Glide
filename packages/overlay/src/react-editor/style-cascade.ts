import { camelToKebab } from '@srivarsank/core';
import type { CssDestination } from './editor-model.js';
import { propertyShorthands, ruleKey, type DestinationContext, type StyleDestination } from './style-destinations.js';

export function kebabToCamel(property: string) {
  return property.startsWith('--') ? property : property.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

/** Parse the preview's inline style so CSSOM expands authored shorthands. */
export function inlineDeclarations(cssText?: string): CSSStyleDeclaration | undefined {
  if (!cssText) return;
  const style = document.createElement('div').style;
  style.cssText = cssText;
  return style;
}

export function inlineOverrides(
  inline: CSSStyleDeclaration | undefined, property: string, important: readonly string[] = [],
) {
  if (!inline) return false;
  return [property, 'all'].some(name => inline.getPropertyValue(name)
    && (!important.includes(property) || inline.getPropertyPriority(name) === 'important'));
}

function parseDeclaration(property: string, value: string) {
  const style = document.createElement('div').style;
  style.setProperty(property, value);
  return style;
}

export function declarationProperties(property: string, value: string) {
  const style = parseDeclaration(property, value);
  return style.length ? Array.from(style) : [property];
}

const logical: Record<string, string> = { top: 'block-start', bottom: 'block-end', left: 'inline-start', right: 'inline-end' };
/** The physical property and its logical twin for horizontal writing: `padding-block` also sets `padding-top`. */
export function equivalentProperties(property: string) {
  const match = /^(padding|margin)-(top|bottom|left|right)$/.exec(property) ?? /^()(top|bottom|left|right)$/.exec(property);
  if (!match) return [property];
  return [property, match[1] ? `${match[1]}-${logical[match[2]]}` : `inset-${logical[match[2]]}`];
}


export function authoredInlineDeclarations(declarations: Record<string, string | null>, cssText?: string) {
  const rendered = inlineDeclarations(cssText);
  return Object.entries(declarations).flatMap(([key, raw]) => {
    if (raw === null) return [];
    const property = camelToKebab(key);
    const browserValue = rendered?.getPropertyValue(property) ?? '';
    const value = CSS.supports(property, raw) ? raw
      : /^-?[\d.]+$/.test(raw) && /^-?[\d.]+px$/.test(browserValue) && Number(raw) === parseFloat(browserValue)
        ? browserValue : '';
    return [{ key, property, value, affected: declarationProperties(property, value) }];
  });
}

/** Utility classes and StyleX may reorder shorthands, so move their individual sides when possible. */
export function expandedInlineValues(
  declarations: ReturnType<typeof authoredInlineDeclarations>, edited: ReadonlySet<string>,
) {
  const values = new Map<string, string>();
  for (const { property, value, affected } of declarations) {
    const parsed = parseDeclaration(property, value);
    const longhands = affected.map(name => [name, parsed.getPropertyValue(name)] as const);
    const entries = longhands.some(([, value]) => !value) ? [[property, value] as const] : longhands;
    for (const [name, value] of entries) {
      if (edited.has(name)) continue;
      values.delete(name);
      values.set(name, value);
    }
  }
  return [...values];
}

/** Include declarations that overlap the removed shorthand so their source order is retained. */
export function overlappingInlineDeclarations(
  declarations: ReturnType<typeof authoredInlineDeclarations>, properties: string[],
) {
  const footprint = (names: string[]) => names.flatMap(name => equivalentProperties(name));
  const affected = new Set(footprint(properties.flatMap(property => [
    ...declarationProperties(camelToKebab(property), 'var(--glide-value)'),
    ...propertyShorthands(kebabToCamel(property)).filter(shorthand => declarations.some(item => item.property === shorthand)),
  ])));
  const selected = new Set<string>();
  let added: boolean;
  do {
    added = false;
    for (const item of declarations) {
      if (selected.has(item.key)) continue;
      const names = footprint([item.property, ...item.affected]);
      if (item.property !== 'all' && !names.some(name => affected.has(name))) continue;
      selected.add(item.key);
      for (const name of names) affected.add(name);
      added = true;
    }
  } while (added);
  return declarations.filter(item => selected.has(item.key));
}

type Specificity = [number, number, number];
const compareSpecificity = (a: Specificity, b: Specificity) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const unknownSpecificity: Specificity = [Number.MAX_SAFE_INTEGER, 0, 0];

/** Score the strongest arm of a selector list. */
function specificity(selector: string): Specificity {
  const tokens = selector.match(/\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:[\w\u0080-\uffff-]|\\.)+|[^\s]/g) ?? [];
  let index = 0;
  function list(): Specificity {
    let max: Specificity = [0, 0, 0];
    let score: Specificity = [0, 0, 0];
    while (index < tokens.length) {
      const token = tokens[index++];
      if (token === ')') break;
      if (token === ',') {
        if (compareSpecificity(score, max) > 0) max = score;
        score = [0, 0, 0];
      } else if (token === '#' || token === '.') {
        score[token === '#' ? 0 : 1]++;
        index++;
      } else if (token === '[') {
        score[1]++;
        while (index < tokens.length && tokens[index++] !== ']') { /* Skip attribute contents. */ }
      } else if (token === ':') {
        const element = tokens[index] === ':';
        if (element) index++;
        const name = tokens[index++]?.toLowerCase();
        if (tokens[index] === '(') {
          index++;
          if (['is', 'not', 'has'].includes(name)) {
            list().forEach((count, i) => { score[i] += count; });
          } else {
            let depth = 1;
            while (index < tokens.length && depth) {
              const argument = tokens[index++];
              if (argument === '(') depth++;
              if (argument === ')') depth--;
            }
            if (name !== 'where') score = unknownSpecificity.slice() as Specificity;
          }
        } else score[element || ['before', 'after', 'first-line', 'first-letter'].includes(name) ? 2 : 1]++;
      } else if (tokens[index] === '|' && tokens[index + 1] !== '|') {
        index++;
      } else if (/^[\w\u0080-\uffff-]/.test(token)) score[2]++;
      else if (!/^(?:[*>+~|]|\/\*)/.test(token)) return unknownSpecificity;
    }
    return compareSpecificity(score, max) > 0 ? score : max;
  }
  return list();
}

function ruleSpecificity(rule: { selector: string; matchedSelectors?: string[] }): Specificity {
  return rule.matchedSelectors?.length
    ? rule.matchedSelectors.map(specificity).reduce((max, score) => compareSpecificity(score, max) > 0 ? score : max)
    : specificity(rule.selector);
}

function overlaps(a: string, b: string) {
  if (a === b || a === 'all' || b === 'all') return true;
  const footprint = (name: string) => declarationProperties(name, 'var(--glide-value)').flatMap(equivalentProperties);
  const left = footprint(a);
  const right = footprint(b);
  return left.some(name => right.includes(name) || propertyShorthands(kebabToCamel(name)).includes(b))
    || right.some(name => propertyShorthands(kebabToCamel(name)).includes(a));
}

export function assertMigrationCascade(context: DestinationContext, destination: StyleDestination, properties: string[],
  options?: { file?: string; offset?: number; baseScope?: boolean; replaceImportant?: boolean }) {
  const existing = destination.kind === 'css' ? destination.destination : undefined;
  const state = destination.kind === 'tailwind' ? destination.state
    : destination.kind === 'stylex' ? destination.condition.pseudo : undefined;
  const selector = existing?.rule.selector ?? (destination.kind === 'new-rule' ? destination.selector
    : '.glide-utility' + (state ? ':hover' : ''));
  const score = existing ? ruleSpecificity(existing.rule) : specificity(selector);
  const file = existing?.rule.file ?? options?.file;
  const sheets = context.stylesheets?.map(sheet => sheet.replaceAll('\\', '/')) ?? [];
  const order = (file?: string) => {
    if (!file) return -1;
    const name = file.replaceAll('\\', '/');
    const exact = sheets.indexOf(name);
    if (exact >= 0) return exact;
    const matches = sheets.flatMap((sheet, index) =>
      sheet.endsWith('/' + name) || name.endsWith('/' + sheet) ? [index] : []);
    return matches.length === 1 ? matches[0] : -1;
  };
  const toSheet = order(file);
  const toOffset = existing?.source.ruleOffset ?? options?.offset;
  const keys = properties.map(camelToKebab);
  const hints = (rule: string) => `(${rule}) would override this value. Choose that rule in Edit styles in.`;
  const rules = new Map((context.matchedRules ?? []).map(rule => [ruleKey(rule), { rule, source: undefined as CssDestination['source'] | undefined }]));
  for (const { rule, source } of context.rules) rules.set(ruleKey(rule), { rule, source });
  const ordered = [...rules.keys()];
  const existingIndex = existing ? ordered.indexOf(ruleKey(existing.rule)) : -1;
  for (const [index, { rule, source }] of [...rules.values()].entries()) {
    if (rule.media && (options?.baseScope || (!rule.matchesViewport && !rule.matchesMedia))) continue;
    const sameRule = existing && ruleKey(existing.rule) === ruleKey(rule);
    const affects = (name: string) => keys.some(key => overlaps(key, name));
    const important = (name: string) => affects(name)
      && !(sameRule && options?.replaceImportant && source?.important?.includes(name) && keys.includes(name));
    if (source?.important?.some(important) || rule.cascade?.important.some(important)) {
      throw new Error('An important rule ' + hints(rule.selector));
    }
    if (sameRule) continue;
    if (![...Object.keys(source?.declarations ?? {}), ...Object.keys(source?.readOnly ?? {}), ...(rule.cascade?.properties ?? [])].some(affects)) continue;
    const comparison = compareSpecificity(ruleSpecificity(rule), score);
    if (comparison > 0) throw new Error('A more specific rule ' + hints(rule.selector));
    if (comparison !== 0) continue;
    const fromSheet = order(rule.file);
    const sameSheet = rule.file === file || (fromSheet >= 0 && fromSheet === toSheet);
    // An authored-only destination has no position in the preview's order.
    const orderedMatch = (source || existing?.rule.cascade) && index < existingIndex;
    const earlier = sameSheet
      ? (source?.ruleOffset !== undefined && toOffset !== undefined ? source.ruleOffset < toOffset
        : orderedMatch)
      : fromSheet >= 0 && toSheet >= 0 && fromSheet < toSheet;
    if (!earlier) throw new Error('An equally specific rule ' + hints(rule.selector));
  }
}
