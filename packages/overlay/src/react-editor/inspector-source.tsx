import { useCallback, useEffect, useMemo, useState } from 'react';
import { Selector } from '@astryxdesign/core/Selector';
import { camelToKebab, styleStates, type InspectorRule, type StyleSources, type StyleState } from '@srivarsank/core';
import type { FieldContext } from './inspector-fields.js';
import type { EditorSession } from './session.js';
import { layerPath, type CssDestination, type EditorSnapshot, type Selection } from './editor-model.js';
import { equivalentProperties, inlineDeclarations, inlineOverrides } from './style-cascade.js';
import { importantCssRule, newRuleKey, newRuleOptions, stylesheetLabel, unresolvedDestination, destinationReadOnly, resolveStyleDestination, ruleKey, stylexKey,
  stylexCondition, tailwindBreakpoint, tailwindScopeOptions, defaultTailwindScope, type DestinationContext } from './style-destinations.js';
import { InlineMigration } from './inline-migration.js';

export function inspectorSelectionKey(selection: Selection) {
  return selection.sharedInstances > 1 ? selection.instanceId
    : selection.source.replace(/(:\d+:\d+):[a-f0-9]+$/i, '$1');
}

function formatRule(rule: InspectorRule) {
  return `${rule.selector} · ${rule.media ?? 'Base'} · ${rule.file.split(/[\\/]/).at(-1)}`;
}

const noRules: readonly CssDestination[] = [];
const noStylesheets: readonly string[] = [];
const cascadeKeywords = /^(inherit|initial|unset|revert|revert-layer)$/i;

type SourceOption = { value: string; label: string; disabled?: boolean };
type ScopeResult = {
  request: string;
  sources?: StyleSources;
  rules: CssDestination[];
  options: SourceOption[];
  matchedRules: InspectorRule[];
  stylesheets: string[];
  error?: string;
};

export function useStyleScope(editor: EditorSession, snapshot: EditorSnapshot, width: number) {
  const { selection, layers, previewPath, styleRulesRevision } = snapshot;
  const instance = selection && snapshot.selectedIds.length === 1 && snapshot.sourceReady && snapshot.connection === 'ready'
    ? selection.instanceId : undefined;
  const layer = instance && JSON.stringify([instance, previewPath]);
  const ancestorClasses = useMemo(() => instance && layerPath(layers, instance)?.map(node => node.className), [layers, instance]);
  const request = layer && JSON.stringify([layer, selection?.source, width, styleRulesRevision, ancestorClasses, selection?.owners]);
  const [found, setFound] = useState<ScopeResult>();
  const [choice, setChoice] = useState<{ layer: string; value: string }>();
  const [scopeChoice, setScopeChoice] = useState<{ layer: string; value: string }>();
  const [stateChoice, setStateChoice] = useState<{ layer: string; value?: StyleState }>();

  useEffect(() => {
    if (!selection || !instance || !request) return;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      const [sourceResult, previewResult] = await Promise.allSettled([
        editor.readStyleSources(selection, signal), editor.styleRules(instance, signal),
      ]);
      if (signal.aborted) return;
      const sources = sourceResult.status === 'fulfilled' ? sourceResult.value : undefined;
      const preview = previewResult.status === 'fulfilled' ? previewResult.value : undefined;
      const reads = await editor.readAuthoredCssRules(preview?.rules ?? [], sources, width, signal);
      if (signal.aborted) return;
      const error = sourceResult.status === 'rejected' ? sourceResult.reason
        : previewResult.status === 'rejected' ? previewResult.reason : undefined;
      setFound({ request, sources, rules: reads.flatMap(read => read.destination ? [read.destination] : []),
        matchedRules: reads.map(({ rule }) => rule),
        options: reads.filter(read => !read.cascadeOnly).map(({ rule, reason }) => ({
          value: ruleKey(rule), label: formatRule(rule) + (reason ? ' · ' + reason : ''), disabled: !!reason,
        })), stylesheets: preview?.stylesheets ?? [],
        error: error instanceof Error ? error.message : undefined });
    })();
    return () => controller.abort();
  }, [editor, instance, request, width]);

  const result = found?.request === request ? found : undefined;
  const destinations = result?.rules ?? noRules;
  const sources = result?.sources;
  const preferred = choice?.layer === layer ? choice?.value ?? 'auto' : 'auto';
  const state = stateChoice?.layer === layer ? stateChoice?.value : undefined;
  const choose = useCallback((value: string) => { if (layer) setChoice({ layer, value }); }, [layer]);
  const chooseState = useCallback((value?: StyleState) => { if (layer) setStateChoice({ layer, value }); }, [layer]);
  const chooseTailwindScope = useCallback((value: string) => {
    if (layer) setScopeChoice({ layer, value });
  }, [layer]);
  const tailwindPreference = scopeChoice?.layer === layer ? scopeChoice?.value : undefined;
  const pending = !!layer && !result;
  return useMemo(() => {
    const options: SourceOption[] = [{ value: 'auto', label: 'Auto' }];
    if (sources?.tailwind.available) options.push({ value: 'tailwind', label: 'Tailwind classes' });
    for (const source of sources?.stylex ?? []) {
      const label = `StyleX · ${source.variable}.${source.key}`;
      options.push({ value: stylexKey(source), disabled: !source.editable,
        label: source.editable ? label : label + ' · ' + (source.reason ?? 'Read-only') });
    }
    options.push(...(result?.options ?? []));
    const context: DestinationContext = {
      preferred, width, state, sources, rules: destinations, matchedRules: result?.matchedRules,
      stylesheets: result?.stylesheets, inlineHas: () => false, cssHas: () => false,
    };
    options.push(...newRuleOptions(context));
    // The label names where a new property goes. Authored properties can have their own destinations.
    const auto = resolveStyleDestination({ ...context, preferred: 'auto' }, '');
    const active = resolveStyleDestination(context, '');
    const destination = active?.kind === 'css' ? active.destination : undefined;
    options[0].label = 'Auto · ' + (auto?.kind === 'tailwind' ? 'Tailwind classes'
      : auto?.kind === 'stylex' ? `StyleX · ${auto.source.variable}.${auto.source.key}`
      : auto?.kind === 'css' ? formatRule(auto.destination.rule)
      : auto?.kind === 'new-rule' ? newRuleOptions(context).find(option => option.value === newRuleKey(auto.file))?.label
        ?? 'New class in ' + stylesheetLabel(auto.file)
      : 'Choose a source');
    const componentOptions = tailwindScopeOptions(sources);
    const tailwindScope = componentOptions.some(option => option.value === tailwindPreference && !option.reason)
      ? tailwindPreference : defaultTailwindScope(componentOptions);
    const breakpoint = tailwindBreakpoint(sources, width);
    const targetsTailwind = preferred === 'tailwind' || (preferred === 'auto' && sources?.tailwind.available);
    const stylex = preferred === 'auto'
      ? sources?.stylex.filter(source => source.editable).reduce<StyleSources['stylex'][number] | undefined>(
        (current, source) => !current || source.order > current.order ? source : current, undefined)
      : sources?.stylex.find(source => stylexKey(source) === preferred);
    const media = stylex && stylexCondition(stylex, '', width, state).media;
    const target = targetsTailwind ? (breakpoint ? `${breakpoint.name} ≥ ${breakpoint.minWidth}px` : 'Base')
      : media ?? destination?.rule.media ?? 'Base';
    const canvasReady = !!active;
    const activeOption = options.find(option => option.value === preferred && !option.disabled);
    return {
      ...context, destinations, options, componentOptions, tailwindScope, chooseTailwindScope, target, chooseState, canvasReady, request,
      rules: destinations.map(({ rule }) => rule), stylesheets: result?.stylesheets ?? noStylesheets,
      choose, pending, destination,
      issue: result?.error ?? (!active && result ? unresolvedDestination(context) : undefined),
      ready: !!layer && !pending && !!activeOption && !result?.error,
    };
  }, [width, destinations, sources, preferred, state, chooseState, choose, pending, result, layer, request, tailwindPreference, chooseTailwindScope]);
}

export type StyleScope = ReturnType<typeof useStyleScope>;

export function useInspectorSource(
  editor: EditorSession, selection: Selection | null, ready: boolean, disabled: boolean, stagedMode: boolean, scope: StyleScope,
) {
  const [inline, setInline] = useState<{ key: string; declarations: Record<string, string>; textEditable?: boolean }>();
  const [generation, refreshInline] = useState(0);
  const instance = selection?.instanceId;
  const source = selection?.source;
  const selectionKey = selection && inspectorSelectionKey(selection);

  useEffect(() => {
    let current = true;
    if (selection && selectionKey && ready) void editor.readInlineStyles(selection).then(value => {
      if (current) setInline({ ...value, key: selectionKey });
    }).catch(() => { if (current) setInline(undefined); });
    return () => { current = false; };
  }, [editor, instance, source, selectionKey, ready, generation, scope.request]);

  const draftInline = selection ? editor.inlineValues(selection) : {};
  const inlineSource = inline?.key === selectionKey ? inline : undefined;
  const authored = { ...inlineSource?.declarations, ...draftInline };
  const inlineCss = useMemo(() => inlineDeclarations(selection?.inlineStyle), [selection?.inlineStyle]);
  const cssDrafts = scope.destinations.map(destination => {
    const values = editor.cssValues(destination);
    const inline = inlineDeclarations(Object.entries(values).flatMap(([property, value]) =>
      value == null ? [] : [property + ':' + value]).join(';'));
    return [destination, { values, inline }] as const;
  });
  const cssRules = new Map(cssDrafts);
  const destinationContext: DestinationContext = {
    preferred: scope.preferred, tailwindScope: scope.tailwindScope, width: scope.width, state: scope.state, sources: scope.sources, rules: scope.destinations,
    matchedRules: scope.matchedRules, stylesheets: scope.stylesheets,
    inlineHas(property) {
      if (Object.hasOwn(authored, property)) return authored[property] != null;
      return equivalentProperties(camelToKebab(property)).some(name => inlineOverrides(inlineCss, name));
    },
    inlineImportant(property) {
      const key = camelToKebab(property);
      return authored[property] !== null && inlineOverrides(inlineCss, key, [key]);
    },
    cssHas(destination, property) {
      const rule = cssRules.get(destination);
      return equivalentProperties(property).some(name => rule?.values[name] != null || inlineOverrides(rule?.inline, name));
    },
    tailwindValues: selection ? (breakpoint, state) => editor.stagedTailwindValues(selection, breakpoint, state, scope.sources, scope.tailwindScope) : undefined,
    stylexValues: selection ? destination => editor.stagedStylexValues(selection, destination) : undefined,
  };
  const resolve = (property: string) => resolveStyleDestination(destinationContext, property);
  const sharedDraft = stagedMode && (selection?.sharedInstances ?? 0) !== 1;
  const stagedReason = (property: string) => sharedDraft && (!scope.sources?.editScopes || resolve(property)?.kind !== 'tailwind')
    ? 'Use Instant to edit layers that share this source.' : undefined;
  const scoped = scope.preferred !== 'auto' || !!scope.destination?.rule.media;
  const styleAccess: FieldContext['styleAccess'] = selection ? {
    scoped,
    reason(property) {
      const destination = resolve(property);
      return stagedReason(property) ?? (destination ? destinationReadOnly(destination, property, scope.state)
        : unresolvedDestination(destinationContext));
    },
    read(property) {
      const destination = resolve(property);
      const exact = authored[property] ?? authored[camelToKebab(property)];
      if (!scope.state && exact != null && (destinationContext.inlineImportant?.(property) || !importantCssRule(destinationContext, property))) return exact;
      if (destination?.kind === 'new-rule') return editor.newRuleValues(selection, destination)[camelToKebab(property)] ?? undefined;
      if (destination?.kind === 'css') {
        const css = destination.destination;
        const key = camelToKebab(property);
        const value = cssRules.get(css)?.values[key];
        if (css.source.readOnly?.[key]
            || (value === css.source.declarations[key] && inlineOverrides(inlineCss, key, css.source.important))) return undefined;
        // A stored cascade keyword is already resolved in the preview. Keep a staged change visible until Apply.
        if (value === css.source.declarations[key] && cascadeKeywords.test(value ?? '')) return undefined;
        return value ?? undefined;
      }
      if (destination?.kind === 'tailwind') return editor.stagedTailwindValues(selection, destination.breakpoint, destination.state, scope.sources, scope.tailwindScope)[property];
      if (destination?.kind === 'stylex') return editor.stagedStylexValues(selection, destination)[property] ?? undefined;
    },
    async write(property, value) {
      await styleAccess?.writeMany?.({ [property]: value });
    },
    async writeMany(styles) {
      if (!scope.ready) throw new Error('Wait for Properties to read the editing source.');
      await editor.writeDestinationStyles(selection, destinationContext, styles);
      if (!stagedMode) refreshInline(value => value + 1);
    },
    canReset(property) { return !sharedDraft && scope.ready && !scope.state && (authored[property] ?? authored[camelToKebab(property)]) != null; },
    async reset(property) {
      if (!styleAccess?.canReset?.(property)) return;
      await editor.resetInlineStyle(selection, property);
      if (!stagedMode) refreshInline(value => value + 1);
    },
  } : undefined;

  const sourceControl = ready && selection ? (
    <section className="inspector-section" aria-label="Style source">
      <div className="inspector-row inspector-source-row">
        <span>Edit in <small title={scope.target}>{scope.target}</small></span>
        <Selector label="Edit styles in" isLabelHidden width="100%" size="sm"
          value={scope.preferred} options={scope.options}
          onChange={next => { if (next) scope.choose(next); }}
          isDisabled={disabled} isLoading={scope.pending} />
      </div>
      {(scope.preferred === 'tailwind' || scope.preferred === 'auto') && scope.componentOptions.length > 0 &&
        <div className="inspector-row">
          <span>Scope</span>
          <Selector label="Tailwind edit scope" isLabelHidden width="100%" size="sm"
            value={scope.tailwindScope}
            options={scope.componentOptions.map(({ value, label, reason }) => ({
              value, label: reason ? label + ' · ' + reason : label, disabled: !!reason,
            }))}
            onChange={next => { if (next) scope.chooseTailwindScope(next); }}
            isDisabled={disabled} />
        </div>}
      <div className="inspector-row">
        <span>State</span>
        <Selector label="Style state" isLabelHidden width="100%" size="sm"
          value={scope.state ?? 'default'}
          options={[{ value: 'default', label: 'Default' }, ...styleStates.map(value => ({ value, label: value }))]}
          onChange={next => scope.chooseState(next && next !== 'default' ? next as StyleState : undefined)}
          isDisabled={disabled} />
      </div>
      {scope.destination && <p className="panel-message">
        CSS rule edits affect every matching element.{stagedMode && ' The canvas updates after Apply.'}
      </p>}
      {(selection.inlineStyle || Object.keys(inlineSource?.declarations ?? {}).length > 0)
        && /\.[jt]sx?:\d+:\d+(?::[a-f0-9]+)?$/i.test(selection.source)
        && <InlineMigration key={selection.instanceId} editor={editor} selection={selection} rules={scope.rules} stylesheets={scope.stylesheets}
          disabled={disabled || scope.pending || selection.sharedInstances !== 1 || editor.getSnapshot().hasDraft} />}
      {scope.issue && <p className="field-error" role="alert">{scope.issue}</p>}
    </section>
  ) : null;

  return { styleAccess, sourceControl, sourcePending: !scope.ready,
    sourceKey: JSON.stringify([scope.preferred, scope.tailwindScope, scope.state, scope.width]), textEditable: inlineSource?.textEditable === true };
}
