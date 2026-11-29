import { startTransition, useActionState, useEffect, useRef, useState, type MouseEvent } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { Check, MessageSquarePlus, MessagesSquare, SquareMousePointer } from 'lucide-react';
import type { Annotation, AnnotationAnchor, AnnotationViewport, InlineStyleReference, InlineStyleScan, SourcePreviewFile } from '@srivarsank/core';
import type { EditorConfig } from '../editor-html.js';
import { SourceDiff } from './staged-controls.js';
import './annotations.css';

type Command =
  | { action: 'create'; text: string; anchor: AnnotationAnchor }
  | { action: 'edit'; id: string; text: string }
  | { action: 'delete'; id: string }
  | { action: 'submit'; ids: string[] }
  | { action: 'scan-inline' }
  | { action: 'submit-inline'; batchId: string; items: InlineStyleReference[]; viewport: AnnotationViewport }
  | { action: 'apply' | 'review'; batchId: string };

type Reply = {
  annotations: Annotation[];
  annotation?: Annotation;
  files?: SourcePreviewFile[];
  scan?: InlineStyleScan;
  batchId?: string;
  error?: string;
};

type AgentRequest = Extract<Command, { action: 'submit' | 'submit-inline' }>;
type Composer = { id?: string; text: string; anchor: AnnotationAnchor };
type Copy = { batchId: string; state: 'copied' | 'manual' };
type Review = { batchId: string; files: SourcePreviewFile[] };

function agentPrompt(batchId: string) {
  return `Use the Glide MCP server to process annotation batch ${batchId}. Read the selected items and their source, then return proposed changes to Glide for my review.`;
}

/** Safari accepts a clipboard write only when it starts in the click, so the text may still be on its way. */
async function copyText(text: Promise<string> | string) {
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    try {
      const blob = Promise.resolve(text).then(value => new Blob([value], { type: 'text/plain' }));
      blob.catch(() => undefined);
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
      return;
    } catch {
      // Fall back to a plain write below; it fails too if the text never arrived.
    }
  }
  await navigator.clipboard.writeText(await text);
}

const labels: Record<Annotation['status'], string> = {
  draft: 'Draft',
  queued: 'Queued',
  running: 'In progress',
  done: 'Done',
  needs_review: 'Needs attention',
  applied: 'Applied',
};

export function useAnnotations(config: EditorConfig, visible: boolean) {
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [loadError, setLoadError] = useState<string>();
  const [focus, setFocus] = useState<string>();
  const [composer, setComposer] = useState<Composer>();
  const [review, setReview] = useState<Review>();
  const [inlineScan, setInlineScan] = useState<InlineStyleScan>();
  const [scanOpen, setScanOpen] = useState(false);
  const [checked, setChecked] = useState<ReadonlySet<string> | null>(null);
  const [lastQueuedBatch, setLastQueuedBatch] = useState<string>();
  const [copy, setCopy] = useState<Copy>();
  const batchWaiter = useRef<{ resolve(batchId: string): void; reject(): void }>(undefined);
  const version = useRef(0);
  const dispatching = useRef(false);
  const received = useRef('');
  const url = config.annotationsUrl;

  // The panel polls every 1.5s. Keep the same list when nothing changed so an
  // idle poll does not re-render the whole editor.
  function receive(list: Annotation[]) {
    const body = JSON.stringify(list);
    if (body === received.current) return;
    received.current = body;
    setAnnotations(list);
  }

  async function request(command?: Command, signal?: AbortSignal): Promise<Reply> {
    if (!url) throw new Error('Annotations are unavailable in this editor.');
    const response = await fetch(url, {
      method: command ? 'POST' : 'GET',
      credentials: 'same-origin',
      headers: {
        Authorization: `Bearer ${config.token}`,
        ...(command ? { 'Content-Type': 'application/json' } : {}),
      },
      body: command ? JSON.stringify(command) : undefined,
      signal,
    });
    const result = await response.json().catch(() => undefined) as Reply | undefined;
    if (!response.ok || !Array.isArray(result?.annotations)) {
      throw new Error(result?.error ?? 'Could not load annotations.');
    }
    return result;
  }

  const [error, run, pending] = useActionState(async (_: string | undefined, command: Command) => {
    version.current++;
    try {
      const result = await request(command);
      receive(result.annotations);
      setLoadError(undefined);
      if (command.action === 'create' || command.action === 'edit') {
        setComposer(undefined);
        if (command.action === 'create') {
          const created = result.annotation;
          if (created) {
            setFocus(created.id);
            setChecked(previous => previous && new Set([...previous, created.id]));
          }
        }
      } else if (command.action === 'submit') {
        setChecked(null);
        setLastQueuedBatch(result.batchId);
        if (result.batchId) batchWaiter.current?.resolve(result.batchId);
      } else if (command.action === 'scan-inline') {
        setInlineScan(result.scan);
      } else if (command.action === 'submit-inline') {
        setScanOpen(false);
        setLastQueuedBatch(result.batchId);
        if (result.batchId) batchWaiter.current?.resolve(result.batchId);
      } else if (command.action === 'review') {
        setReview({ batchId: command.batchId, files: result.files ?? [] });
      } else if (command.action === 'apply') {
        setReview(undefined);
      } else if (command.action === 'delete' && command.id === focus) {
        setFocus(undefined);
        setComposer(undefined);
      }
    } catch (error) {
      return error instanceof Error ? error.message : 'Could not update annotations.';
    } finally {
      // A request that did not return a batch has nothing to copy.
      batchWaiter.current?.reject();
      batchWaiter.current = undefined;
      version.current++;
      dispatching.current = false;
    }
  }, undefined);

  useEffect(() => {
    if (!url || !visible || pending) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const current = version.current;
      try {
        const result = await request(undefined, controller.signal);
        if (!controller.signal.aborted && current === version.current) {
          receive(result.annotations);
          setLoadError(undefined);
        }
      } catch (error) {
        if (!controller.signal.aborted && current === version.current) {
          setLoadError(error instanceof Error ? error.message : 'Could not load annotations.');
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(refresh, 1500);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [url, visible, pending, config.token]);

  const drafts = annotations.filter(note => note.status === 'draft').map(note => note.id);
  const selected = checked ? drafts.filter(id => checked.has(id)) : drafts;
  const queued = annotations.filter(note => note.status === 'queued');
  const queuedBatchId = queued.some(note => note.batchId === lastQueuedBatch) ? lastQueuedBatch : queued.at(-1)?.batchId;
  function toggleDraft(id: string) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setChecked(next);
  }
  function send(command: Command) {
    if (dispatching.current) return;
    dispatching.current = true;
    startTransition(() => run(command));
  }
  /** One click records the selected items as a batch and copies the agent prompt that names it. */
  function requestAgent(command: AgentRequest) {
    if (dispatching.current) return;
    const batch = new Promise<string>((resolve, reject) => {
      batchWaiter.current = { resolve, reject: () => reject(new Error('The request was not created.')) };
    });
    setCopy(undefined);
    copyText(batch.then(agentPrompt)).then(
      async () => setCopy({ batchId: await batch, state: 'copied' }),
      () => batch.then(batchId => setCopy({ batchId, state: 'manual' }), () => undefined));
    send(command);
  }
  async function copyAgain(batchId: string) {
    try {
      await copyText(agentPrompt(batchId));
      setCopy({ batchId, state: 'copied' });
    } catch {
      setCopy({ batchId, state: 'manual' });
    }
  }

  return {
    annotations, focus, setFocus, composer, setComposer, review,
    closeReview: () => setReview(undefined),
    inlineScan, scanOpen, closeScan: () => setScanOpen(false),
    scanInline() {
      setInlineScan(undefined);
      setScanOpen(true);
      send({ action: 'scan-inline' });
    },
    error: error ?? loadError, pending, selected, queuedBatchId, toggleDraft, send, requestAgent, copyAgain,
    copy: copy && copy.batchId === queuedBatchId ? copy.state : undefined,
  };
}

type Annotations = ReturnType<typeof useAnnotations>;

/** The latest request still waiting for an agent: how its prompt reached the clipboard, or the prompt to copy. */
function AgentHandoff({ notes, batchId }: { notes: Annotations; batchId: string }) {
  return <div className="annotation-handoff">
    {notes.copy === 'copied'
      ? <p role="status">Prompt copied. Paste it into your MCP-connected coding agent.</p>
      : <p>Paste this prompt into your MCP-connected coding agent to start the request.</p>}
    {notes.copy === 'manual' && <textarea aria-label="Agent prompt" value={agentPrompt(batchId)} readOnly rows={3}
      onFocus={event => event.currentTarget.select()} />}
    <Button label={notes.copy === 'copied' ? 'Copy again' : 'Copy prompt'} size="sm" variant="secondary"
      onClick={() => void notes.copyAgain(batchId)} />
  </div>;
}

export function AnnotationPanel({ notes, placing, canPlace, onPlace, onAddToSelection, onFocus }: {
  notes: Annotations;
  placing: boolean;
  canPlace: boolean;
  onPlace(): void;
  onAddToSelection?: () => void;
  onFocus(note: Annotation): void;
}) {
  const { annotations, composer, pending, selected } = notes;
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (composer) input.current?.focus({ preventScroll: true });
  }, [composer?.id, composer?.anchor]);

  useEffect(() => {
    if (!notes.focus) return;
    list.current?.querySelector<HTMLElement>(`[data-annotation-id="${CSS.escape(notes.focus)}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [notes.focus]);

  return (
    <div className="annotation-panel">
      <div className="annotation-toolbar">
        <Button label={placing ? 'Cancel pin' : 'Add pin'} size="sm" variant="secondary"
          icon={<Icon icon={MessageSquarePlus} size="sm" />} onClick={onPlace} isDisabled={!canPlace || pending || !!composer} />
        <Button label="Annotate layer" size="sm" variant="secondary"
          icon={<Icon icon={SquareMousePointer} size="sm" />} onClick={() => onAddToSelection?.()}
          isDisabled={!onAddToSelection || pending || !!composer || placing} />
        <Button label="Find inline styles…" size="sm" variant="secondary" aria-haspopup="dialog"
          onClick={notes.scanInline} isDisabled={pending || !!composer || placing} />
      </div>
      {notes.queuedBatchId && <AgentHandoff key={notes.queuedBatchId} notes={notes} batchId={notes.queuedBatchId} />}
      {composer && (
        <form className="annotation-composer" onSubmit={event => {
          event.preventDefault();
          if (!composer.text.trim()) return;
          notes.send(composer.id
            ? { action: 'edit', id: composer.id, text: composer.text }
            : { action: 'create', anchor: composer.anchor, text: composer.text });
        }}>
          <label htmlFor="annotation-text">Annotation{composer.anchor.label ? ` · ${composer.anchor.label}` : ''}</label>
          <textarea id="annotation-text" ref={input} rows={3} maxLength={4000}
            value={composer.text} disabled={pending}
            onChange={event => notes.setComposer({ ...composer, text: event.currentTarget.value })} />
          <div className="annotation-actions">
            <Button type="button" label="Cancel" size="sm" variant="ghost" isDisabled={pending}
              onClick={() => notes.setComposer(undefined)} />
            <Button type="submit" label={composer.id ? 'Save' : 'Add annotation'} size="sm"
              isDisabled={pending || !composer.text.trim()} />
          </div>
        </form>
      )}
      <div className="annotation-list" ref={list}>
        {!annotations.length && !composer && <div className="annotation-empty">
          <Icon icon={MessagesSquare} size="md" />
          <p>{placing ? 'Click the canvas to place a pin.' : 'Add notes or find inline styles, then copy a prompt for your coding agent.'}</p>
        </div>}
        {annotations.map((note, index) => (
          <article key={note.id} className="annotation-item" data-annotation-id={note.id} data-active={note.id === notes.focus}>
            {note.status === 'draft' && <label className="annotation-select">
              <input type="checkbox" aria-label={`Include annotation ${index + 1}`}
                checked={selected.includes(note.id)} disabled={pending} onChange={() => notes.toggleDraft(note.id)} />
            </label>}
            <button type="button" className="annotation-jump" aria-label={`Go to annotation ${index + 1}`}
              aria-describedby={`annotation-note-${note.id}`}
              onClick={() => onFocus(note)}>
              <span className="annotation-number">{index + 1}</span>
              <span>
                <span className="annotation-state" data-status={note.status}>
                  {(note.status === 'done' || note.status === 'applied') && <Check size={13} aria-hidden="true" />}
                  {labels[note.status]}
                </span>
                <span className="annotation-target">
                  {note.anchor.kind === 'source' ? note.anchor.source : note.anchor.label || note.anchor.url}
                </span>
              </span>
              <span className="annotation-note" id={`annotation-note-${note.id}`}>{note.text}</span>
            </button>
            {note.message && <p className="annotation-result">{note.message}</p>}
            {note.status === 'draft' && (
              <div className="annotation-actions">
                <Button label="Edit" size="sm" variant="ghost" isDisabled={pending || !!composer || placing}
                  onClick={() => notes.setComposer({ id: note.id, anchor: note.anchor, text: note.text })} />
                <Button label="Delete" size="sm" variant="ghost" isDisabled={pending || !!composer || placing}
                  onClick={() => notes.send({ action: 'delete', id: note.id })} />
              </div>
            )}
            {(note.status === 'needs_review' || note.status === 'done' || note.status === 'applied') && (
              <div className="annotation-actions">
                <Button label="Create follow-up" size="sm" variant="ghost" isDisabled={pending || !!composer || placing}
                  onClick={() => notes.setComposer({ anchor: note.anchor, text: note.text })} />
                {note.hasProposal && note.status !== 'applied' && note.batchId && (
                  <Button label="Review changes" size="sm" variant="ghost" isDisabled={pending}
                    onClick={() => note.batchId && notes.send({ action: 'review', batchId: note.batchId })} />
                )}
              </div>
            )}
          </article>
        ))}
      </div>
      {notes.error && <p className="annotation-error" role="alert">{notes.error}</p>}
      <footer className="annotation-footer">
        <Button label={`Copy agent prompt (${selected.length})`} size="sm" width="100%"
          onClick={() => notes.requestAgent({ action: 'submit', ids: selected })}
          isDisabled={!selected.length || pending || !!composer || placing} />
      </footer>
    </div>
  );
}

const maxInlineBatchSize = 100;

export function InlineStyleReview({ notes, viewport }: { notes: Annotations; viewport: AnnotationViewport }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const batchId = useRef<string | undefined>(undefined);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const { inlineScan, scanOpen, pending } = notes;
  const items = inlineScan?.items ?? [];
  const location = ({ file, line, column }: InlineStyleReference) => `${file}:${line}:${column}`;
  const sendable = items.filter(item => selected.has(location(item)));
  const overLimit = sendable.length > maxInlineBatchSize;

  function changeSelection(next: Set<string>) {
    batchId.current = undefined;
    setSelected(next);
  }

  useEffect(() => {
    if (scanOpen) dialog.current?.showModal();
    else {
      dialog.current?.close();
      changeSelection(new Set());
    }
  }, [scanOpen]);

  return <dialog ref={dialog} className="staged-dialog" aria-labelledby="inline-style-review-title"
    onCancel={event => { event.preventDefault(); if (!pending) notes.closeScan(); }}>
    <div className="staged-dialog-body">
      <header>
        <div>
          <h2 id="inline-style-review-title">Inline styles</h2>
          {inlineScan && <p>{items.length} source {items.length === 1 ? 'location' : 'locations'}</p>}
        </div>
        <Button label="Close" size="sm" variant="ghost" isDisabled={pending} onClick={notes.closeScan} />
      </header>
      <div className="staged-review" aria-busy={pending}>
        {!inlineScan && pending && <p role="status">Scanning JSX source…</p>}
        {inlineScan?.limited && <p>The scan reached its limit. The list shows partial results.</p>}
        {!!inlineScan?.skipped && <p>{inlineScan.skipped} files or folders could not be scanned.</p>}
        {inlineScan && !items.length && <p>No explicit style attributes found in scanned JSX source.</p>}
        {!!items.length && <div className="inline-style-selection">
          <Button label="Select all" size="sm" variant="secondary"
            isDisabled={pending || sendable.length === items.length}
            onClick={() => changeSelection(new Set(items.map(location)))} />
          <Button label="Clear selection" size="sm" variant="ghost" isDisabled={pending || !sendable.length}
            onClick={() => changeSelection(new Set())} />
        </div>}
        {overLimit && <p role="status">Select up to {maxInlineBatchSize} locations per request.</p>}
        {!!items.length && <fieldset className="inline-style-findings" aria-label="Inline style locations" disabled={pending}>
          {items.map(item => {
            const key = location(item);
            const checked = selected.has(key);
            return <label key={key}>
              <input type="checkbox" aria-label={key} checked={checked}
                onChange={() => {
                  const next = new Set(selected);
                  if (checked) next.delete(key);
                  else next.add(key);
                  changeSelection(next);
                }} />
              <span>
                <strong>{key} · &lt;{item.element}&gt;</strong>
                <code>{item.preview}</code>
              </span>
            </label>;
          })}
        </fieldset>}
        {!pending && notes.error && <p className="staged-error" role="alert">{notes.error}</p>}
      </div>
      <footer>
        <Button label="Rescan" size="sm" variant="secondary" isDisabled={pending} onClick={() => {
          changeSelection(new Set());
          notes.scanInline();
        }} />
        <Button label={`Copy agent prompt (${sendable.length})`} size="sm" isDisabled={!sendable.length || overLimit || pending}
          onClick={() => notes.requestAgent({ action: 'submit-inline', batchId: batchId.current ??= crypto.randomUUID(),
            items: sendable.map(({ file, line, column, digest }) => ({ file, line, column, digest })), viewport })} />
      </footer>
    </div>
  </dialog>;
}

export function AnnotationReview({ notes, isStaged }: { notes: Annotations; isStaged: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { review, pending } = notes;
  useEffect(() => {
    if (review && !dialog.current?.open) dialog.current?.showModal();
    if (!review && dialog.current?.open) dialog.current?.close();
  }, [review]);

  return (
    <dialog ref={dialog} className="staged-dialog" aria-label="Annotation changes"
      onCancel={event => { if (pending) event.preventDefault(); else notes.closeReview(); }}>
      {review && <div className="staged-dialog-body">
        <header>
          <h2>Annotation changes</h2>
          <Button label="Close" size="sm" variant="ghost" isDisabled={pending} onClick={notes.closeReview} />
        </header>
        <div className="staged-review">
          <SourceDiff files={review.files} />
          {!review.files.length && <p>No source changes.</p>}
          {notes.error && <p className="staged-error" role="alert">{notes.error}</p>}
          {isStaged && <p>Apply or discard your staged editor changes first.</p>}
        </div>
        <footer>
          <Button label="Apply changes" size="sm" isDisabled={pending || isStaged || !review.files.length}
            onClick={() => notes.send({ action: 'apply', batchId: review.batchId })} />
        </footer>
      </div>}
    </dialog>
  );
}

export function AnnotationCanvas({ notes, route, scroll, width, height, scale, placing, onPlace, onSelect, center }: {
  notes: Annotations;
  route: string;
  scroll: { x: number; y: number };
  width: number;
  height: number;
  scale: number;
  placing: boolean;
  onPlace(point: { x: number; y: number }, viewport: { width: number; height: number }): void;
  onSelect(note: Annotation): void;
  center?: { x: number; y: number };
}) {
  const placement = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (placing) placement.current?.focus({ preventScroll: true });
  }, [placing]);

  function place(event: MouseEvent<HTMLButtonElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    const x = event.detail === 0 ? width / 2 : (event.clientX - box.left) / scale;
    const y = event.detail === 0 ? height / 2 : (event.clientY - box.top) / scale;
    onPlace({ x, y }, { width, height });
  }

  return (
    <div className="annotation-canvas">
      {placing && <button type="button" ref={placement} aria-label="Place annotation on canvas"
        className="annotation-placement" onClick={place}><span>Click to place a pin</span></button>}
      {notes.annotations.map((note, index) => {
        if (note.anchor.kind === 'source' || note.anchor.url !== route) return null;
        const active = note.id === notes.focus;
        const x = active && center ? center.x : note.anchor.x * (width / note.anchor.viewportWidth) - scroll.x;
        const y = active && center ? center.y : note.anchor.y - scroll.y;
        if (x < 0 || x > width || y < 0 || y > height) return null;
        const complete = note.status === 'done' || note.status === 'applied';
        return <button type="button" key={note.id} aria-label={`Annotation ${index + 1}, ${labels[note.status]}`}
          aria-pressed={active} className="annotation-pin" data-complete={complete}
          style={{ left: x * scale, top: y * scale }}
          onClick={() => onSelect(note)}>
          {complete ? <Check size={14} aria-hidden="true" /> : index + 1}
        </button>;
      })}
    </div>
  );
}
