import { isGeneratedStylesheet, camelToKebab, styleStatePattern, baseStyleSelector as baseSelector, type InspectorRule, type StyleSources, type StylesheetCandidate, type StyleState, type StylexStyleSource } from '@srivarsank/core';
import type { CssDestination } from './editor-model.js';

export type StyleDestination =
  | { kind: 'new-rule'; file: string; selector: string; media?: string | null; className?: string; alternatives?: string[]; module?: { binding: string; key: string } }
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
  stylesheets?: readonly string[];
  matchedRules?: readonly InspectorRule[];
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

const selectorStates = (selector: string) => [...selector.matchAll(styleStatePattern)].map(match => match[1]);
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

export const newRuleKey = (file: string) => JSON.stringify(['new-rule', file]);
const isModule = (file: string) => /\.module\.(css|scss)$/i.test(file);

function newRuleFiles(context: DestinationContext) {
  const imports = context.sources?.stylesheets ?? [];
  const matched = [...new Set((context.matchedRules ?? context.rules.map(({ rule }) => rule)).map(rule => rule.file))];
  const loaded = context.stylesheets ?? [];
  const usableGlobal = (file: string) => /\.(css|scss)$/i.test(file) && !isModule(file) && !isGeneratedStylesheet(file)
    && !imports.some(candidate => sameFile(candidate.file, file) && candidate.reason);
  const uniqueGlobal = (files: readonly string[]) => {
    const usable = files.filter(usableGlobal);
    return usable.length === 1 ? usable[0] : undefined;
  };
  const candidates: StylesheetCandidate[] = imports.filter(candidate => !candidate.reason && !isGeneratedStylesheet(candidate.file)
    && (candidate.module ? !!candidate.binding : usableGlobal(candidate.file)));
  for (const file of [...matched, ...loaded].filter(usableGlobal)) {
    if (!candidates.some(candidate => sameFile(candidate.file, file))) candidates.push({ file, module: false });
  }
  const global = imports.filter(candidate => !candidate.module && usableGlobal(candidate.file)).at(-1)?.file
    ?? uniqueGlobal(matched) ?? uniqueGlobal(loaded);
  return { candidates, global };
}

/** Name a stylesheet like the rule labels do, adding parent folders only when names collide. */
export function stylesheetLabel(file: string, files: readonly string[] = []) {
  const parts = file.split(/[\\/]/).filter(Boolean);
  const others = files.filter(other => !sameFile(other, file)).map(other => other.split(/[\\/]/).filter(Boolean));
  for (let depth = 1; depth < parts.length; depth++) {
    const tail = parts.slice(-depth).join('/');
    if (!others.some(other => other.slice(-depth).join('/') === tail)) return tail;
  }
  return parts.join('/');
}

export function newRuleOptions(context: DestinationContext) {
  if (!context.sources?.suggestedClass) return [];
  const files = newRuleFiles(context).candidates.map(({ file }) => file);
  return files.map(file => ({ value: newRuleKey(file), label: 'New class in ' + stylesheetLabel(file, files) }));
}

export function unresolvedDestination(context: DestinationContext) {
  if (context.preferred !== 'auto') return 'Choose an available editing source.';
  return newRuleOptions(context).length ? 'Choose a stylesheet for the new class.'
    : "Import a stylesheet to edit this layer's styles.";
}

export function resolveNewRule(context: DestinationContext): Extract<StyleDestination, { kind: 'new-rule' }> | undefined {
  const { sources, state, preferred } = context;
  if (!sources?.suggestedClass) return;
  const { candidates, global } = newRuleFiles(context);
  const rules = context.matchedRules ?? context.rules.map(({ rule }) => rule);
  const existingClass = sources.staticClasses.find(name => /^[a-z_][\w-]*$/i.test(name)
    && !rules.some(rule => baseSelector(rule.selector) === '.' + name));
  const knownFiles = [...rules.map(rule => rule.file), ...(context.stylesheets ?? [])];
  const candidate = preferred === 'auto'
    ? (existingClass && global ? undefined : candidates.find(candidate => candidate.module))
      ?? candidates.find(candidate => global && sameFile(candidate.file, global))
    : candidates.find(candidate => newRuleKey(candidate.file) === preferred
      || knownFiles.some(file => sameFile(file, candidate.file) && newRuleKey(file) === preferred));
  if (!candidate) return;
  const suffix = state ? ':' + state : '';
  if (candidate.module && candidate.binding) {
    const key = sources.suggestedClass.moduleKey;
    return { kind: 'new-rule', file: candidate.file, selector: '.' + key + suffix, module: { binding: candidate.binding, key },
      ...(sources.suggestedClass.moduleAlternatives && { alternatives: sources.suggestedClass.moduleAlternatives }) };
  }
  const className = existingClass ?? sources.suggestedClass.className;
  return { kind: 'new-rule', file: candidate.file, selector: '.' + className + suffix,
    ...(!existingClass && { className,
      ...(sources.suggestedClass.classAlternatives && { alternatives: sources.suggestedClass.classAlternatives }) }) };
}

export function dedicatedInlineDestination(context: DestinationContext, destination: StyleDestination): StyleDestination | undefined {
  const tailwind = destination.kind === 'tailwind' ? destination : undefined;
  const sharedVariant = tailwind && tailwindScopeOptions(context.sources).some(option =>
    option.value === context.tailwindScope && option.variant);
  if ((tailwind && !sharedVariant) || destination.kind === 'stylex' && destination.source.dedicated) return destination;
  const css = destination.kind === 'css' ? destination.destination.rule : undefined;
  const selector = css?.selector ?? (destination.kind === 'new-rule' ? destination.selector : '');
  const base = baseSelector(selector);
  const classes = /^\.[a-z_][\w-]*(?:\.[a-z_][\w-]*)*$/i.test(base) ? base.slice(1).split('.') : [];
  const global = (name: string) => !!context.sources?.staticClasses.includes(name);
  const module = (name: string, file: string) => !!context.sources?.cssModules.some(source => source.editable
    && !source.conditional && source.local === name && sameFile(source.file, file));
  const attached = (name: string, file: string) => isModule(file) ? module(name, file) : global(name);
  if (css && classes.some(name => attached(name, css.file) && context.sources?.dedicatedClasses?.includes(name))) return destination;
  if (destination.kind === 'new-rule' && (destination.className || destination.module
    || classes.some(name => context.sources?.dedicatedClasses?.includes(name)))) return destination;

  const file = css?.file ?? (destination.kind === 'new-rule' ? destination.file : undefined);
  const condition = destination.kind === 'stylex' ? destination.condition : undefined;
  const state = (context.state ?? tailwind?.state ?? selectorStates(selector).at(0) ?? condition?.pseudo?.slice(1)) as StyleState | undefined;
  const fresh = { ...context, state, sources: context.sources && { ...context.sources, staticClasses: [] } };
  const rule = (file && resolveNewRule({ ...fresh, preferred: newRuleKey(file) })) || resolveNewRule({ ...fresh, preferred: 'auto' });
  if (!rule) return;

  const candidates = classes.length ? classes : [...selector.matchAll(/\.([a-z_][\w-]*)/gi)].map(match => match[1]);
  const matching = candidates.filter(name => attached(name, rule.file)).at(-1);
  const name = rule.module?.key ?? rule.className;
  const breakpoint = tailwind?.breakpoint && context.sources?.tailwind.breakpoints.find(item => item.name === tailwind.breakpoint);
  return { ...rule, selector: '.' + name + (matching ? '.' + matching : '') + (state ? ':' + state : ''),
    media: css?.media ?? condition?.media?.replace(/^@media\s*/i, '') ?? (breakpoint ? `(min-width: ${breakpoint.minWidth}px)` : null) };
}

/** True when removing an inline flow offset would expose another authored offset. */
export function hasAuthoredFlowOffset(context: DestinationContext, property: 'position' | 'translate', reset: string) {
  const defaultValue = (value: unknown) => value === reset || value === 'initial' || value === 'unset';
  const active = (rule: InspectorRule) => (!rule.media || rule.matchesViewport || rule.matchesMedia)
    && !selectorStates(rule.selector).length;
  const rules = context.rules.filter(({ rule }) => active(rule));
  return rules.some(({ source }) =>
    (Object.hasOwn(source.declarations, property) && !defaultValue(source.declarations[property]))
    || Object.hasOwn(source.readOnly ?? {}, property) || Object.hasOwn(source.declarations, 'all'))
    || !!context.matchedRules?.some(rule => {
      if (!active(rule) || !rule.cascade) return false;
      const read = rules.find(entry => ruleKey(entry.rule) === ruleKey(rule));
      return rule.cascade.properties.includes('all')
        || (rule.cascade.properties.includes(property) && !Object.hasOwn(read?.source.declarations ?? {}, property));
    })
    || !!context.sources?.tailwind.classes.some(source => source.property === property
      && source.className.split(':').at(-1) !== (property === 'position' ? 'static' : 'translate-none'))
    || !!context.sources?.stylex.some(source => source.values.some(value => value.property === property
      && [value.value, ...Object.values(value.conditions)].some(authored => authored != null && !defaultValue(authored))));
}

export function propertyShorthands(property: string) {
  return (shorthands[property] ?? []).map(camelToKebab);
}

export function resolveStyleDestination(context: DestinationContext, property: string): StyleDestination | undefined {
  const { preferred, sources, state, width } = context;
  const breakpoint = tailwindBreakpoint(sources, width)?.name;
  const tailwind: StyleDestination = { kind: 'tailwind', breakpoint, state };
  const stylex = (source: StylexStyleSource): Extract<StyleDestination, { kind: 'stylex' }> => ({
    kind: 'stylex', source, condition: stylexCondition(source, property, width, state),
  });
  const css = (destination: CssDestination): StyleDestination => ({ kind: 'css', destination });
  const scoped = context.rules.find(({ rule }) => ruleKey(rule) === preferred);
  const stylexSources = (sources?.stylex ?? []).filter(source => source.editable).sort((a, b) => b.order - a.order);
  if (preferred === 'tailwind') return sources?.tailwind.available ? tailwind : undefined;
  const explicitStylex = stylexSources.find(source => stylexKey(source) === preferred);
  if (explicitStylex) return stylex(explicitStylex);
  const rules = activeCssRules(context);
  const matchingCss = (rule: CssDestination) => css(cssTarget(rule, rules, state) ?? rule);
  if (scoped) return matchingCss(scoped);
  if (preferred !== 'auto') return resolveNewRule(context);
  const important = importantCssRule(context, property);
  if (important) return css(important);
  const variants = [breakpoint, state].filter(Boolean);
  const authoredTailwind = sources?.tailwind.classes.some(item =>
    camelToKebab(item.property) === camelToKebab(property) && (!item.variants.length
      || (item.variants.length === variants.length && item.variants.every(variant => variants.includes(variant)))));
  if (sources?.tailwind.available
      && (authoredTailwind || context.tailwindValues?.(breakpoint, state)[property] != null)) return tailwind;
  const sets = [camelToKebab(property), ...propertyShorthands(property)];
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
  if (baseCss && cssTarget(baseCss, rules, state)) return matchingCss(baseCss);
  if (sources?.tailwind.available) return tailwind;
  if (stylexSources[0]) return stylex(stylexSources[0]);
  const fallback = defaultCssRule(rules) ?? (state && defaultCssRule(context.rules.filter(({ rule }) => !selectorStates(rule.selector).length)))
    ?? moduleBaseRule(sources, rules)
    ?? context.rules.filter(({ rule }) => !rule.media && !selectorStates(rule.selector).length
      && sources?.staticClasses?.some(name => rule.selector === '.' + name)).at(-1);
  const target = fallback && cssTarget(fallback, rules, state);
  return target ? css(target) : resolveNewRule(context);
}

/** A CSS module class is the element's own stylesheet, so a new property goes to its base rule. */
export function moduleBaseRule(sources: StyleSources | undefined, rules: readonly CssDestination[]) {
  const modules = (sources?.cssModules ?? []).filter(source => source.editable && !source.conditional);
  return rules.filter(({ rule }) => !rule.media && modules.some(source =>
    source.selector === rule.selector && rule.file.replace(/\\/g, '/').endsWith(source.file.replace(/\\/g, '/')))).at(-1);
}

export function destinationReadOnly(destination: StyleDestination | undefined, property: string, state?: StyleState) {
  if (!destination) return 'Choose an available editing source.';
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

/** Expose authored module targets while retaining unmatched compiled rules for cascade checks. */
export function authoredCssRules(previewRules: readonly InspectorRule[], sources: StyleSources | undefined, width: number) {
  const modules = sources?.cssModules.filter(source => source.rules.length) ?? [];
  type Candidate = { rule: InspectorRule; disabled?: string; cascadeOnly?: true };
  const authored = new Map<string, Candidate>();
  for (const source of modules) {
    if (isGeneratedStylesheet(source.file)) continue;
    for (const { media, selector = source.selector } of source.rules) {
      const matchesViewport = media && matchesStyleWidth(media, width);
      const rule: InspectorRule = { file: source.file, selector, media, ...(matchesViewport && { matchesViewport: true }) };
      authored.set(ruleKey(rule), { rule, disabled: source.editable ? undefined : source.reason ?? 'This CSS module source is read-only.' });
    }
  }

  function matchesModuleSelector(compiled: string, selector: string) {
    if (compiled === selector) return true;
    const compound = /^((?:\.[\w-]+)+)(:[\w-]+)?$/;
    const actual = compound.exec(compiled);
    const local = compound.exec(selector);
    if (!actual || !local || actual[2] !== local[2]) return false;
    const classes = actual[1].slice(1).split('.');
    const names = local[1].slice(1).split('.');
    return classes.length === names.length && names.every((name, index) => classes[index] === name
      || new RegExp('(?:^|[_-])' + name + '(?:[_-]|$)').test(classes[index]));
  }

  const result: Candidate[] = [];
  for (const rule of previewRules) {
    if (rule.generated || isGeneratedStylesheet(rule.file)) continue;
    if (!isModule(rule.file)) {
      result.push({ rule });
      continue;
    }
    const matches = [...authored].filter(([, candidate]) => sameFile(candidate.rule.file, rule.file)
      && candidate.rule.media?.replace(/\s+/g, '') === rule.media?.replace(/\s+/g, '')
      && matchesModuleSelector(rule.selector, candidate.rule.selector));
    if (matches.length === 1) {
      const [key, candidate] = matches[0];
      authored.delete(key);
      result.push({ ...candidate, rule: { ...rule, ...candidate.rule } });
    } else if (rule.cascade) result.push({ rule, cascadeOnly: true });
  }
  return [...result, ...authored.values()];
}
