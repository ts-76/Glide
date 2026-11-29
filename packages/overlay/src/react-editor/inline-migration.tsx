import { useRef, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Selector } from '@astryxdesign/core/Selector';
import { camelToKebab, type InspectorRule } from '@srivarsank/core';
import type { InspectorSource, Selection } from './editor-model.js';
import type { EditorSession } from './session.js';
import { SourceDiff } from './staged-controls.js';

function ruleKey(rule: InspectorRule) {
  return JSON.stringify([rule.file, rule.selector]);
}

export function InlineMigration({ editor, selection, rules, disabled }: {
  editor: EditorSession; selection: Selection; rules: readonly InspectorRule[]; disabled: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [source, setSource] = useState<InspectorSource>();
  const [keys, setKeys] = useState<string[]>([]);
  const [destination, setDestination] = useState('');
  const [review, setReview] = useState<Awaited<ReturnType<EditorSession['previewInlineMigration']>>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const base = rules.filter(rule => rule.media === null);
  const rule = base.find(rule => ruleKey(rule) === destination);

  function reset() {
    setSource(undefined);
    setKeys([]);
    setDestination('');
    setReview(undefined);
    setError('');
  }

  async function open() {
    reset();
    if (base.length === 1) setDestination(ruleKey(base[0]));
    dialog.current?.showModal();
    setBusy(true);
    try {
      const inline = await editor.readInlineStyles(selection);
      const properties = Object.keys(inline.declarations);
      if (!properties.length) throw new Error('This layer has no authored inline declarations to move.');
      setSource(inline);
      setKeys(properties);
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Glide could not read the inline styles.');
    } finally {
      setBusy(false);
    }
  }

  async function preview() {
    if (!source || !rule) return;
    setBusy(true);
    setError('');
    try {
      setReview(await editor.previewInlineMigration(selection, source, rule, keys));
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Glide could not prepare the source diff.');
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    if (!review?.files.length) return;
    setBusy(true);
    setError('');
    try {
      await editor.applyInlineMigration(selection, review.edits);
      dialog.current?.close();
    } catch (error) {
      setReview(undefined);
      setError(error instanceof Error ? error.message.replace(/^[A-Z_]+: /, '') : 'Glide could not move the styles.');
    } finally {
      setBusy(false);
    }
  }

  return <>
    <Button label="Move inline styles…" size="sm" variant="secondary" isDisabled={disabled}
      aria-haspopup="dialog" onClick={() => void open()} />
    <dialog ref={dialog} className="staged-dialog" aria-label="Move inline styles"
      onClose={reset} onCancel={event => { if (busy) event.preventDefault(); }}>
      <div className="staged-dialog-body">
        <header>
          <div>
            <h2>Move inline styles</h2>
            <p>The base rule applies to every element matching its selector.</p>
          </div>
          <Button label="Cancel" size="sm" variant="ghost" isDisabled={busy} onClick={() => dialog.current?.close()} />
        </header>
        <div className="staged-review" aria-busy={busy}>
          {!base.length && <p>Add a base CSS rule that matches this layer before moving styles.</p>}
          {!review && base.length > 0 && <Selector label="Base CSS rule" size="sm" width="100%"
            value={destination} isDisabled={busy}
            options={base.map(rule => ({ value: ruleKey(rule), label: `${rule.selector} · ${rule.file.split(/[\\/]/).at(-1)}` }))}
            onChange={value => setDestination(value ?? '')} />}
          {!review && source && <fieldset className="inline-migration-fields" disabled={busy}>
            <legend>Declarations to move</legend>
            {Object.entries(source.declarations).map(([property, value]) => (
              <label key={property}>
                <input type="checkbox" checked={keys.includes(property)} onChange={event => {
                  const checked = event.currentTarget.checked;
                  setKeys(previous => checked ? [...previous, property] : previous.filter(key => key !== property));
                }} />
                <code>{camelToKebab(property)}: {value}</code>
              </label>
            ))}
          </fieldset>}
          {review?.files.length ? <SourceDiff files={review.files} /> : review && <p>No source changes.</p>}
          {error && <p className="staged-error" role="alert">{error}</p>}
        </div>
        <footer>
          {review ? <>
            <Button label="Back" size="sm" variant="ghost" isDisabled={busy} onClick={() => setReview(undefined)} />
            <Button label="Apply migration" size="sm" variant="primary" isLoading={busy}
              isDisabled={busy || disabled || !review.files.length} onClick={() => void apply()} />
          </> : <Button label="Review changes" size="sm" variant="primary" isLoading={busy}
            isDisabled={busy || disabled || !source || !rule || !keys.length} onClick={() => void preview()} />}
        </footer>
      </div>
    </dialog>
  </>;
}
