import { startTransition, useActionState, useEffect, useRef, useState, type MouseEvent } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { Check, MessageSquarePlus, MessagesSquare, Send, SquareMousePointer } from 'lucide-react';
import type { Annotation, AnnotationAnchor, SourcePreviewFile } from '@srivarsank/core';
import type { ReactEditorConfig } from '../react-editor-html.js';
import { SourceDiff } from './staged-controls.js';
import './annotations.css';

type Command =
  | { action: 'create'; text: string; anchor: AnnotationAnchor }
  | { action: 'edit'; id: string; text: string }
  | { action: 'delete'; id: string }
  | { action: 'submit'; ids: string[] }
  | { action: 'apply' | 'review'; batchId: string };

type Reply = {
  annotations: Annotation[];
  annotation?: Annotation;
  files?: SourcePreviewFile[];
  error?: string;
};

type Composer = { id?: string; text: string; anchor: AnnotationAnchor };
type Review = { batchId: string; files: SourcePreviewFile[] };

const labels: Record<Annotation['status'], string> = {
  draft: 'Draft',
  queued: 'Sent',
  running: 'In progress',
  done: 'Done',
  needs_review: 'Needs attention',
  applied: 'Applied',
};

export function useAnnotations(config: ReactEditorConfig, visible: boolean) {
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [loadError, setLoadError] = useState<string>();
  const [focus, setFocus] = useState<string>();
  const [composer, setComposer] = useState<Composer>();
  const [review, setReview] = useState<Review>();
  const [checked, setChecked] = useState<ReadonlySet<string> | null>(null);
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

  return {
    annotations, focus, setFocus, composer, setComposer, review,
    closeReview: () => setReview(undefined),
    error: error ?? loadError, pending, selected, toggleDraft, send,
  };
}

type Annotations = ReturnType<typeof useAnnotations>;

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
      </div>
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
          <p>{placing ? 'Click the canvas to place a pin.' : 'Pin a note to the canvas or a selected layer, then send the notes to your agent together.'}</p>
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
                <span className="annotation-target">{note.anchor.label || note.anchor.url}</span>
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
        <Button label={`Send to agent (${selected.length})`} size="sm" width="100%"
          icon={<Icon icon={Send} size="sm" />}
          onClick={() => notes.send({ action: 'submit', ids: selected })}
          isDisabled={!selected.length || pending || !!composer || placing} />
      </footer>
    </div>
  );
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
        if (note.anchor.url !== route) return null;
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
