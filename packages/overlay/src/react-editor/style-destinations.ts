import { camelToKebab, styleStates, type InspectorRule, type StyleSources, type StyleState, type StylexStyleSource } from '@srivarsank/core';
import type { CssDestination } from './editor-model.js';

export type StyleDestination =
  | { kind: 'inline' }
  | { kind: 'tailwind'; breakpoint?: string; state?: StyleState }
  | { kind: 'stylex'; source: StylexStyleSource; condition: { pseudo?: string; media?: string } }
  | { kind: 'css'; destination: CssDestination };

export interface DestinationContext {
  preferred: string;
  tailwindScope?: string;
  width: number;
  state?: StyleState;
  sources?: StyleSources;
  rules: readonly CssDestination[];
  inlineHas(property: string): boolean;
  inlineImportant?(property: string): boolean;
  cssHas(destination: CssDestination, property: string): boolean;
  tailwindValues?(breakpoint?: string, state?: StyleState): Record<string, string>;
  stylexValues?(destination: Extract<StyleDestination, { kind: 'stylex' }>): Record<string, string | null>;
}

export function tailwindScopeOptions(sources?: StyleSources): ScopeOption[] {
  const scopes = sources?.editScopes;
  if (!scopes) return [];
  return [
    { value: 'element', label: `Every <${scopes.component}>` },
    ...scopes.usages.map((usage, index) => ({
      value: `usage:${index}:${usage.name}`,
      label: `This <${usage.name}> · ${usage.file.split(/[\\/]/).at(-1)}:${usage.line}`,
      usage,
      reason: usage.reason,
    })),
    ...scopes.variants.map(variant => ({
      value: JSON.stringify(['variant', variant.definition, variant.group, variant.option]),
      label: `Every <${scopes.component} ${variant.group}=${JSON.stringify(variant.option)}>`
        + (variant.shared ? ` · Shared ${variant.definition}` : ''),
      variant,
    })),
  ];
}

export interface ScopeOption {
  value: string;
  label: string;
  reason?: string;
  usage?: NonNullable<StyleSources['editScopes']>['usages'][number];
  variant?: NonNullable<StyleSources['editScopes']>['variants'][number];
}

export function defaultTailwindScope(options: ScopeOption[]) {
  return options.filter(option => option.usage && !option.reason).at(-1)?.value ?? 'element';
}

export const ruleKey = (rule: InspectorRule) => JSON.stringify([rule.file, rule.selector, rule.media]);
export const stylexKey = (source: StylexStyleSource) => JSON.stringify(['stylex', source.variable, source.key]);

export function tailwindBreakpoint(sources: StyleSources | undefined, width: number) {
  return sources?.tailwind.breakpoints.reduce<StyleSources['tailwind']['breakpoints'][number] | undefined>(
    (target, breakpoint) => breakpoint.minWidth <= width && (!target || breakpoint.minWidth > target.minWidth)
      ? breakpoint : target, undefined,
  );
}

/** Width-only media conditions, using the default CSS media-query font size for em/rem. */
export function matchesStyleWidth(media: string, width: number) {
  return media.replace(/^@media\s*/i, '').split(',').some(query =>
    query.trim().replace(/^(?:only\s+)?(?:screen|all)\s+and\s+/i, '').split(/\s+and\s+/i).every(part => {
      const match = /^\(\s*(min|max)-width\s*:\s*(\d+(?:\.\d+)?|\.\d+)(px|em|rem)?\s*\)$/i.exec(part.trim());
      if (!match || (!match[3] && Number(match[2]) !== 0)) return false;
      const limit = Number(match[2]) * (!match[3] || match[3].toLowerCase() === 'px' ? 1 : 16);
      return match[1].toLowerCase() === 'min' ? width >= limit : width <= limit;
    }),
  );
}

export function stylexCondition(source: StylexStyleSource, property: string, width: number, state?: StyleState) {
  const pseudo = state && ':' + state;
  const value = source.values.find(value => camelToKebab(value.property) === camelToKebab(property));
  const paths = (values: StylexStyleSource['values']) => values.flatMap(value => Object.keys(value.conditions));
  const mediaFrom = (keys: string[]) => keys.flatMap(path => {
    const parts = path.split(' > ');
    if (parts.length > 2 || parts.some(part => !part.startsWith('@media') && part !== pseudo)) return [];
    const media = parts.find(part => part.startsWith('@media'));
    return media && matchesStyleWidth(media, width) ? [media] : [];
  }).at(-1);
  const media = mediaFrom(value ? paths([value]) : []) ?? mediaFrom(paths(source.values));
  return { ...(pseudo && { pseudo }), ...(media && { media }) };
}

const statePattern = new RegExp(`(?<![\\\\:]):(${styleStates.join('|')})(?![\\w-])`, 'g');
const selectorStates = (selector: string) => [...selector.matchAll(statePattern)].map(match => match[1]);
const baseSelector = (selector: string) => selector.replace(statePattern, '');
function targetsState(selector: string, state: StyleState) {
  // Functional and attribute selectors can mention a state without targeting it.
  if (/[()\[\]]/.test(selector)) return false;
  return selector.split(',').every(part => {
    const states = selectorStates(part);
    return states.length === 1 && states[0] === state;
  });
}

export function defaultCssRule(rules: readonly CssDestination[]) {
  const media = rules.filter(({ rule }) => rule.matchesViewport);
  return media.every(({ rule }) => rule.selector === media[0]?.rule.selector) ? media.at(-1) : undefined;
}

function cssTarget(rule: CssDestination, rules: readonly CssDestination[], state?: StyleState) {
  if (!state || targetsState(rule.rule.selector, state)) return rule;
  const matches = rules.filter(candidate => candidate.rule.file === rule.rule.file
    && baseSelector(candidate.rule.selector) === baseSelector(rule.rule.selector));
  return matches.find(candidate => candidate.rule.media === rule.rule.media)
    ?? matches.filter(candidate => candidate.rule.media).at(-1) ?? matches.at(-1);
}

function activeCssRules(context: DestinationContext) {
  const { state } = context;
  return context.rules.filter(({ rule }) => (!rule.media || rule.matchesViewport)
    && (state ? targetsState(rule.selector, state) : !selectorStates(rule.selector).length));
}

export function importantCssRule(context: DestinationContext, property: string) {
  if (context.inlineImportant?.(property)) return;
  const key = camelToKebab(property);
  return activeCssRules(context).filter(({ source }) => source.important?.includes(key)).at(-1);
}

const sides = (name: string, block: string, inline: string) => ({
  [name + 'Top']: [name, name + 'Block', name + 'BlockStart'], [name + 'Bottom']: [name, name + 'Block', name + 'BlockEnd'],
  [name + 'Left']: [name, name + 'Inline', name + 'InlineStart'], [name + 'Right']: [name, name + 'Inline', name + 'InlineEnd'],
  [block]: [name], [inline]: [name],
});
/** Shorthands that also set a Properties field, so a value authored through them counts as authored. */
const shorthands: Record<string, string[]> = {
  ...sides('padding', 'paddingBlock', 'paddingInline'), ...sides('margin', 'marginBlock', 'marginInline'),
  borderTopLeftRadius: ['borderRadius'], borderTopRightRadius: ['borderRadius'],
  borderBottomRightRadius: ['borderRadius'], borderBottomLeftRadius: ['borderRadius'],
  borderColor: ['border'], borderWidth: ['border'], borderStyle: ['border'], rowGap: ['gap'], columnGap: ['gap'],
  flexGrow: ['flex'], flexShrink: ['flex'], flexBasis: ['flex'], flexDirection: ['flexFlow'], flexWrap: ['flexFlow'],
  gridTemplateColumns: ['gridTemplate'], gridTemplateRows: ['gridTemplate'],
  fontFamily: ['font'], fontSize: ['font'], fontWeight: ['font'], fontStyle: ['font'], lineHeight: ['font'],
  backgroundColor: ['background'], backgroundImage: ['background'], textDecorationLine: ['textDecoration'],
  top: ['inset'], right: ['inset'], bottom: ['inset'], left: ['inset'],
};

export function resolveStyleDestination(context: DestinationContext, property: string): StyleDestination | undefined {
  const { preferred, sources, state, width } = context;
  const inline: StyleDestination = { kind: 'inline' };
  const breakpoint = tailwindBreakpoint(sources, width)?.name;
  const tailwind: StyleDestination = { kind: 'tailwind', breakpoint, state };
  const stylex = (source: StylexStyleSource): Extract<StyleDestination, { kind: 'stylex' }> => ({
    kind: 'stylex', source, condition: stylexCondition(source, property, width, state),
  });
  const css = (destination: CssDestination): StyleDestination => ({ kind: 'css', destination });
  const scoped = context.rules.find(({ rule }) => ruleKey(rule) === preferred);
  const stylexSources = (sources?.stylex ?? []).filter(source => source.editable).sort((a, b) => b.order - a.order);
  if (preferred === 'inline') return inline;
  if (preferred === 'tailwind') return sources?.tailwind.available ? tailwind : undefined;
  const explicitStylex = stylexSources.find(source => stylexKey(source) === preferred);
  if (explicitStylex) return stylex(explicitStylex);
  const rules = activeCssRules(context);
  const matchingCss = (rule: CssDestination) => css(cssTarget(rule, rules, state) ?? rule);
  if (scoped) return matchingCss(scoped);
  if (preferred !== 'auto') return;
  const important = importantCssRule(context, property);
  if (important) return css(important);
  if (context.inlineHas(property)) return inline;
  const variants = [breakpoint, state].filter(Boolean);
  const authoredTailwind = sources?.tailwind.classes.some(item =>
    camelToKebab(item.property) === camelToKebab(property) && (!item.variants.length
      || (item.variants.length === variants.length && item.variants.every(variant => variants.includes(variant)))));
  if (sources?.tailwind.available
      && (authoredTailwind || context.tailwindValues?.(breakpoint, state)[property] != null)) return tailwind;
  const sets = [property, ...(shorthands[property] ?? [])].map(camelToKebab);
  const authoredStylex = stylexSources.map(stylex).find(destination =>
    destination.source.values.some(value => sets.includes(camelToKebab(value.property)))
      || context.stylexValues?.(destination)[property] != null);
  if (authoredStylex) return authoredStylex;
  const setsProperty = (destination: CssDestination) => {
    const key = camelToKebab(property);
    return context.cssHas(destination, key) || destination.source.readOnly?.[key] != null || destination.source.readOnly?.[property] != null;
  };
  const authoredRules = rules.filter(setsProperty);
  const authoredBase = authoredRules.at(-1);
  // Like a Tailwind breakpoint prefix, a value authored in the base rule is overridden in the rule for this viewport.
  const viewportRule = authoredBase && !authoredBase.rule.media ? rules.filter(({ rule }) => rule.matchesViewport
    && rule.file === authoredBase.rule.file && rule.selector === authoredBase.rule.selector).at(-1) : undefined;
  const authoredCss = authoredRules.filter(({ rule }) => rule.media).at(-1) ?? viewportRule ?? authoredBase;
  if (authoredCss) return css(authoredCss);
  const baseCss = state && context.rules.filter(({ rule }) => (!rule.media || rule.matchesViewport)
    && !selectorStates(rule.selector).length).filter(setsProperty).at(-1);
  if (baseCss) return matchingCss(baseCss);
  if (sources?.tailwind.available) return tailwind;
  if (stylexSources[0]) return stylex(stylexSources[0]);
  const fallback = defaultCssRule(rules) ?? (state && defaultCssRule(context.rules.filter(({ rule }) => !selectorStates(rule.selector).length)))
    ?? moduleBaseRule(sources, rules);
  return fallback ? matchingCss(fallback) : inline;
}

/** A CSS module class is the element's own stylesheet, so a new property goes to its base rule. */
export function moduleBaseRule(sources: StyleSources | undefined, rules: readonly CssDestination[]) {
  const modules = (sources?.cssModules ?? []).filter(source => source.editable && !source.conditional);
  return rules.filter(({ rule }) => !rule.media && modules.some(source =>
    source.selector === rule.selector && rule.file.replace(/\\/g, '/').endsWith(source.file.replace(/\\/g, '/')))).at(-1);
}

export function destinationReadOnly(destination: StyleDestination | undefined, property: string, state?: StyleState) {
  if (!destination) return 'Choose an available editing source.';
  if (destination.kind === 'inline' && state) return 'Inline styles cannot target :' + state + '.';
  if (destination.kind === 'css') {
    const { rule, source } = destination.destination;
    if (state && !targetsState(rule.selector, state)) return 'No authored :' + state + ' rule is available for this source.';
    if (!state && selectorStates(rule.selector).length) return 'Select the state for this authored rule.';
    return source.readOnly?.[camelToKebab(property)] ?? source.readOnly?.[property];
  }
  if (destination.kind === 'stylex') {
    const value = destination.source.values.find(value => camelToKebab(value.property) === camelToKebab(property));
    const token = value && [value.value, ...Object.values(value.conditions)].find(value => typeof value === 'object');
    if (typeof token === 'object') return 'This value uses the StyleX token ' + token.token + '.';
  }
}

function sameFile(left: string, right: string) {
  const a = left.replaceAll('\\', '/'), b = right.replaceAll('\\', '/');
  return a === b || a.endsWith('/' + b) || b.endsWith('/' + a);
}

export const isGeneratedRuleError = (reason: string) => reason.startsWith('GENERATED_RULE:');

/** Replace compiled module selectors with their authored counterparts. */
export function authoredCssRules(previewRules: readonly InspectorRule[], sources: StyleSources | undefined, width: number) {
  const modules = sources?.cssModules.filter(source => source.rules.length) ?? [];
  return [
    ...previewRules.filter(rule => !rule.generated && !modules.some(source => sameFile(source.file, rule.file)
      && (rule.selector === source.selector || rule.selector.split(/[^\w-]+/).some(name =>
        name.split(/[_-]+/).includes(source.local))))),
    ...modules.flatMap(source => source.rules.map(({ media }) => {
      const matchesViewport = media && (matchesStyleWidth(media, width) || previewRules.some(rule =>
        rule.matchesViewport && rule.media === media && sameFile(source.file, rule.file)));
      return {
        rule: { file: source.file, selector: source.selector, media,
          ...(matchesViewport ? { matchesViewport: true as const } : {}) },
        disabled: source.editable ? undefined : source.reason ?? 'This CSS module source is read-only.',
      };
    })),
  ].map(candidate => 'rule' in candidate ? candidate : { rule: candidate, disabled: undefined });
}
