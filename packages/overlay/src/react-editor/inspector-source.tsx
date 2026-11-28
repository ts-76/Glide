import { startTransition, useActionState, useEffect, useState } from 'react';
import { Selector } from '@astryxdesign/core/Selector';
import { camelToKebab, type InspectorRule } from '@srivarsank/core';
import type { FieldContext } from './inspector-fields.js';
import type { EditorSession } from './session.js';
import type { CssDestination, Selection } from './editor-model.js';

export function inspectorSelectionKey(selection: Selection) {
  return selection.sharedInstances > 1 ? selection.instanceId
    : selection.source.replace(/(:\d+:\d+):[a-f0-9]+$/i, '$1');
}

function formatRule(rule: InspectorRule) {
  return `${rule.selector} · ${rule.media ?? 'Base'} · ${rule.file.split(/[\\/]/).at(-1)}`;
}

export function useInspectorSource(
  editor: EditorSession, selection: Selection | null, ready: boolean, disabled: boolean, stagedMode: boolean,
) {
  const [rules, setRules] = useState<InspectorRule[]>([]);
  const [inline, setInline] = useState<{ key: string; declarations: Record<string, string>; textEditable?: boolean }>();
  const [destination, setDestination] = useState<CssDestination>();
  const [reloadError, setReloadError] = useState<string>();
  const [generation, refreshInline] = useState(0);
  const instance = selection?.instanceId;
  const source = selection?.source;
  const selectionKey = selection && inspectorSelectionKey(selection);

  useEffect(() => {
    let current = true;
    setRules([]);
    setDestination(undefined);
    setReloadError(undefined);
    if (selection && ready) void editor.styleRules(selection).then(value => {
      if (current) setRules(value);
    }).catch(() => {});
    return () => { current = false; };
  }, [editor, instance, ready]);

  useEffect(() => {
    let current = true;
    if (selection && selectionKey && ready) void editor.readInlineStyles(selection).then(value => {
      if (current) setInline({ ...value, key: selectionKey });
    }).catch(() => { if (current) setInline(undefined); });
    return () => { current = false; };
  }, [editor, instance, source, selectionKey, ready, generation]);

  const [error, choose, pending] = useActionState(async (_: string | null, index: string) => {
    if (index === 'inline') {
      setDestination(undefined);
      return null;
    }
    setReloadError(undefined);
    const rule = rules[Number(index)];
    if (!rule) return 'This CSS rule is no longer available.';
    try {
      const selected = await editor.readCssRule(rule);
      if (editor.getSnapshot().selection?.instanceId !== instance) return null;
      setDestination(selected);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Glide could not read this CSS rule.';
    }
  }, null);

  const scoped = destination && rules.includes(destination.rule) ? destination : undefined;
  const digest = scoped && editor.sourceDigest(scoped.source.file);
  const needsReload = !!scoped && scoped.source.digest !== digest;
  useEffect(() => {
    if (!scoped || !needsReload) return;
    let current = true;
    setReloadError(undefined);
    void editor.readCssRule(scoped.rule).then(value => {
      if (current) setDestination(previous => previous === scoped ? value : previous);
    }, error => {
      if (current) setReloadError(error instanceof Error ? error.message : 'Glide could not refresh this CSS rule.');
    });
    return () => { current = false; };
  }, [editor, scoped, needsReload, digest]);

  const preferred = scoped ? String(rules.indexOf(scoped.rule)) : 'inline';
  const draftInline = selection ? editor.inlineValues(selection) : {};
  const inlineSource = inline?.key === selectionKey ? inline : undefined;
  const authored = { ...inlineSource?.declarations, ...draftInline };
  const scopedValues = scoped ? editor.cssValues(scoped) : null;
  const styleAccess: FieldContext['styleAccess'] = selection ? {
    scoped: !!scoped,
    read(property) {
      const exact = scopedValues ? scopedValues[camelToKebab(property)] : authored[property];
      if (scopedValues) return exact ?? '';
      if (exact != null) return exact;
      return exact === null ? selection.styles[property] : undefined;
    },
    async write(property, value) {
      await styleAccess?.writeMany?.({ [property]: value });
    },
    async writeMany(styles) {
      if (scoped) {
        await editor.writeCssStyles(selection, scoped, styles);
      } else {
        await editor.writeStyles(selection, styles);
        if (!stagedMode) refreshInline(value => value + 1);
      }
    },
    canReset(property) { return !scoped && authored[property] != null; },
    async reset(property) {
      await editor.resetInlineStyle(selection, property);
      if (!stagedMode) refreshInline(value => value + 1);
    },
  } : undefined;

  const sourceControl = ready && selection ? (
    <section className="inspector-section" aria-label="Style source">
      <div className="inspector-row">
        <span>Edit in</span>
        <Selector label="Edit styles in" isLabelHidden width="100%" size="sm" value={preferred}
          options={[{ value: 'inline', label: 'This layer (inline)' }, ...rules.map((rule, index) => ({
            value: String(index), label: formatRule(rule),
          }))]} onChange={next => { if (next) startTransition(() => choose(next)); }}
          isDisabled={disabled || pending} isLoading={pending} />
      </div>
      {scoped && <p className="panel-message">
        All elements matching this rule are affected.{stagedMode && ' The canvas updates after Apply.'}
      </p>}
      {(error || reloadError) && <p className="field-error" role="alert">{error || reloadError}</p>}
    </section>
  ) : null;

  return { styleAccess, sourceControl, sourcePending: pending || needsReload, sourceKey: preferred, textEditable: inlineSource?.textEditable === true };
}
