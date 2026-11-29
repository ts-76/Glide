import { useCallback, useEffect, useMemo, useState } from 'react';
import { Selector } from '@astryxdesign/core/Selector';
import { camelToKebab, type InspectorRule } from '@srivarsank/core';
import type { FieldContext } from './inspector-fields.js';
import type { EditorSession } from './session.js';
import { layerPath, type CssDestination, type EditorSnapshot, type Selection } from './editor-model.js';
import { inlineDeclarations, inlineOverrides } from './style-cascade.js';
import { InlineMigration } from './inline-migration.js';

export function inspectorSelectionKey(selection: Selection) {
  return selection.sharedInstances > 1 ? selection.instanceId
    : selection.source.replace(/(:\d+:\d+):[a-f0-9]+$/i, '$1');
}

function formatRule(rule: InspectorRule) {
  return `${rule.selector} · ${rule.media ?? 'Base'} · ${rule.file.split(/[\\/]/).at(-1)}`;
}

function ruleKey(rule: InspectorRule) {
  return JSON.stringify([rule.file, rule.selector, rule.media]);
}

const noRules: readonly InspectorRule[] = [];
const noStylesheets: readonly string[] = [];
const cascadeKeywords = /^(inherit|initial|unset|revert|revert-layer)$/i;

/** One style destination for the properties panel and canvas gestures. */
export function useStyleScope(editor: EditorSession, snapshot: EditorSnapshot, width: number) {
  const { selection, layers, previewPath, styleRulesRevision } = snapshot;
  const instance = selection && snapshot.selectedIds.length === 1 && snapshot.sourceReady
    ? selection.instanceId : undefined;
  const layer = instance && JSON.stringify([instance, previewPath]);
  const ancestorClasses = useMemo(() => instance && layerPath(layers, instance)?.map(node => node.className), [layers, instance]);
  const request = layer && JSON.stringify([layer, width, styleRulesRevision, ancestorClasses]);
  const [found, setFound] = useState<{ request: string; rules?: InspectorRule[]; stylesheets?: string[]; error?: string }>();
  const [choice, setChoice] = useState<{ layer: string; value: string }>();
  const [loaded, setLoaded] = useState<{ request: string; key: string; destination?: CssDestination; error?: string }>();

  useEffect(() => {
    if (!instance || !request) return;
    let current = true;
    void editor.styleRules(instance).then(
      result => { if (current) setFound({ request, ...result }); },
      error => { if (current) setFound({ request, error: error.message }); },
    );
    return () => { current = false; };
  }, [editor, instance, request]);

  const ruleList = found?.request === request ? found : undefined;
  const rules = ruleList?.rules ?? noRules;
  const stylesheets = ruleList?.stylesheets ?? noStylesheets;
  const preferred = choice && choice.layer === layer ? choice.value : 'auto';
  const activeRules = rules.filter(rule => rule.matchesViewport);
  const autoRule = activeRules.every(rule => rule.selector === activeRules[0]?.selector) ? activeRules.at(-1) : undefined;
  const rule = preferred === 'auto' ? autoRule : rules.find(rule => ruleKey(rule) === preferred);
  const key = rule ? ruleKey(rule) : undefined;
  const current = request === loaded?.request && loaded?.key === key ? loaded : undefined;
  const destination = current?.destination;
  const digest = destination && editor.sourceDigest(destination.source.file);
  const stale = !!destination && digest !== destination.source.digest;

  useEffect(() => {
    if (!request || !rule || !key || (destination && !stale)) return;
    let current = true;
    void editor.readCssRule(rule).then(
      destination => { if (current) setLoaded({ request, key, destination }); },
      error => { if (current) setLoaded({ request, key, error: error.message }); },
    );
    return () => { current = false; };
  }, [editor, request, rule, key, destination, stale, digest]);

  const choose = useCallback((value: string) => {
    if (layer) setChoice({ layer, value });
  }, [layer]);
  let issue = preferred === 'inline' ? undefined : ruleList?.error ?? current?.error;
  if (!issue && ruleList?.rules && !rule) {
    if (preferred === 'auto' && activeRules.length > 1) issue = 'Several media rules match. Choose one to edit.';
    else if (preferred !== 'auto' && preferred !== 'inline') issue = 'Choose an available CSS rule.';
  }
  const pending = !!layer && preferred !== 'inline' && !issue && (!ruleList || (!!rule && (!destination || stale)));
  const ready = !!layer && !pending && !issue;
  const autoLabel = autoRule ? `Auto · ${formatRule(autoRule)}`
    : activeRules.length ? 'Auto · Choose a rule' : ruleList?.rules ? 'Auto · Inline' : 'Auto';
  return useMemo(() => ({
    width, rules, stylesheets, preferred, rule, destination, choose, issue, pending, ready, autoLabel,
  }), [width, rules, stylesheets, preferred, rule, destination, choose, issue, pending, ready, autoLabel]);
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
  }, [editor, instance, source, selectionKey, ready, generation]);

  const scoped = scope.destination;
  const draftInline = selection ? editor.inlineValues(selection) : {};
  const inlineSource = inline?.key === selectionKey ? inline : undefined;
  const authored = { ...inlineSource?.declarations, ...draftInline };
  const scopedValues = scoped ? editor.cssValues(scoped) : null;
  const inlineCss = useMemo(() => inlineDeclarations(selection?.inlineStyle), [selection?.inlineStyle]);
  const styleAccess: FieldContext['styleAccess'] = selection ? {
    scoped: !!scoped,
    read(property) {
      if (scoped && scopedValues) {
        const key = camelToKebab(property);
        if (inlineOverrides(inlineCss, key, scoped.source.important)) return undefined;
        const value = scopedValues[key];
        // A stored cascade keyword is already resolved in the preview. Keep a staged change visible until Apply.
        if (value === scoped.source.declarations[key] && cascadeKeywords.test(value ?? '')) return undefined;
        return value ?? undefined;
      }
      const exact = authored[property];
      if (exact != null) return exact;
      return exact === null ? selection.styles[property] : undefined;
    },
    async write(property, value) {
      await styleAccess?.writeMany?.({ [property]: value });
    },
    async writeMany(styles) {
      if (!scope.ready) throw new Error('Choose an editing source before changing styles.');
      if (scoped) {
        await editor.writeCssStyles(selection, scoped, styles);
      } else {
        await editor.writeStyles(selection, styles);
        if (!stagedMode) refreshInline(value => value + 1);
      }
    },
    canReset(property) { return scope.ready && !scoped && authored[property] != null; },
    async reset(property) {
      await editor.resetInlineStyle(selection, property);
      if (!stagedMode) refreshInline(value => value + 1);
    },
  } : undefined;

  const sourceControl = ready && selection ? (
    <section className="inspector-section" aria-label="Style source">
      <div className="inspector-row">
        <span>Edit in</span>
        <Selector label="Edit styles in" isLabelHidden width="100%" size="sm"
          value={scope.preferred === 'auto' || scope.preferred === 'inline' || scope.rule ? scope.preferred : ''}
          options={[{ value: 'auto', label: scope.autoLabel }, { value: 'inline', label: 'This layer (inline)' },
            ...scope.rules.map(rule => ({ value: ruleKey(rule), label: formatRule(rule) }))]}
          onChange={next => { if (next) scope.choose(next); }}
          isDisabled={disabled} isLoading={scope.pending} />
      </div>
      {scoped && <p className="panel-message">
        All elements matching this rule are affected.{stagedMode && ' The canvas updates after Apply.'}
      </p>}
      {(selection.inlineStyle || Object.keys(inlineSource?.declarations ?? {}).length > 0)
        && /\.[jt]sx?:\d+:\d+(?::[a-f0-9]+)?$/i.test(selection.source)
        && <InlineMigration key={selection.instanceId} editor={editor} selection={selection} rules={scope.rules} stylesheets={scope.stylesheets}
          disabled={disabled || scope.pending || selection.sharedInstances !== 1 || editor.getSnapshot().hasDraft} />}
      {scope.issue && <p className="field-error" role="alert">{scope.issue}</p>}
    </section>
  ) : null;

  return { styleAccess, sourceControl, sourcePending: !scope.ready,
    sourceKey: scope.rule ? ruleKey(scope.rule) : 'inline', textEditable: inlineSource?.textEditable === true };
}
