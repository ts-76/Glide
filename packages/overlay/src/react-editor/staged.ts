import { MAX_STAGED_FILES, MAX_STAGED_OPERATIONS, type SourcePreviewFile, type SourcePreviewResult } from '@srivarsank/core';

export interface StagedEdit {
  file: string;
  expectedDigest: string;
  line: number;
  column: number;
  hash?: string | null;
  change: { type: 'style'; value: Record<string, string>; authoringRepresentation: 'inline' }
    | { type: 'text'; value: string };
}

export interface PreviewTarget {
  source: string;
  instanceId: string;
  originalText?: string;
}

interface Draft {
  edit: StagedEdit;
  targets: PreviewTarget[];
}

type Mode = 'instant' | 'staged';
type Review = { status: 'idle' | 'loading' } | { status: 'error'; error: string }
  | { status: 'ready'; files: SourcePreviewFile[] };

export interface StagedSnapshot {
  mode: Mode;
  count: number;
  review: Review;
  applying: boolean;
}

export function createStagedChanges(options: {
  postToPreview(message: object): void;
  requestPreview(edits: StagedEdit[]): Promise<SourcePreviewResult>;
  apply(edits: StagedEdit[]): Promise<void>;
  onChange?(snapshot: StagedSnapshot): void;
}) {
  const drafts = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  let state: StagedSnapshot = { mode: 'instant', count: 0, review: { status: 'idle' }, applying: false };

  function update(change: Partial<StagedSnapshot>) {
    state = { ...state, ...change, count: drafts.size };
    options.onChange?.(state);
    for (const listener of listeners) listener();
  }

  function show(draft: Draft) {
    const { change } = draft.edit;
    for (const target of draft.targets) {
      if (change.type === 'style') {
        options.postToPreview({ type: 'glide:preview-style', sourceId: target.source, instanceId: target.instanceId,
          styles: change.value, channel: 'staged' });
      } else {
        options.postToPreview({ type: 'glide:optimistic-text', source: target.source, instanceId: target.instanceId,
          value: change.value, channel: 'staged', previousValue: target.originalText });
        // previousValue describes an inline edit already in the DOM. A new frame has its own baseline.
        target.originalText = undefined;
      }
    }
  }

  async function stage(edit: StagedEdit, target: PreviewTarget) {
    if (state.mode !== 'staged' || state.applying) throw new Error('Wait for the staged save to finish.');
    const key = JSON.stringify([edit.file, edit.line, edit.column, edit.change.type]);
    const existing = drafts.get(key);
    for (const draft of drafts.values()) {
      if (draft.edit.file === edit.file && draft.edit.expectedDigest !== edit.expectedDigest) {
        throw new Error('This file changed since staging began. Discard the draft and edit the latest source.');
      }
    }
    if (!existing && drafts.size >= MAX_STAGED_OPERATIONS) {
      throw new Error(`Review up to ${MAX_STAGED_OPERATIONS} staged edits before making more changes.`);
    }
    const { change } = edit;
    const nextEdit = change.type === 'style' && existing?.edit.change.type === 'style'
      ? { ...edit, change: { ...change, value: { ...existing.edit.change.value, ...change.value } } } : edit;
    const otherEdits = [...drafts.entries()].filter(([id]) => id !== key).map(([, draft]) => draft.edit);
    const edits = [...otherEdits, nextEdit];
    if (new Set(edits.map(item => item.file)).size > MAX_STAGED_FILES) {
      throw new Error(`Review up to ${MAX_STAGED_FILES} source files before staging another file.`);
    }
    if (new TextEncoder().encode(JSON.stringify(edits)).byteLength > 128 * 1024) {
      throw new Error('Review the current draft before staging more text or styles.');
    }
    const targets = existing?.targets.filter(item => item.instanceId !== target.instanceId) ?? [];
    const draft = { edit: nextEdit, targets: [...targets, { ...target }] };
    drafts.set(key, draft);
    show(draft);
    update({ review: { status: 'idle' } });
  }

  function replay(resolveInstance?: (source: string, knownInstance: string) => string | undefined) {
    for (const draft of drafts.values()) {
      if (!resolveInstance) {
        show(draft);
        continue;
      }
      const resolved = new Map<string, PreviewTarget>();
      for (const target of draft.targets) {
        const id = resolveInstance(target.source, target.instanceId);
        if (id) {
          target.instanceId = id;
          resolved.set(id, target);
        }
      }
      show({ ...draft, targets: [...resolved.values()] });
    }
  }

  function clear(keep: boolean) {
    options.postToPreview({ type: 'glide:clear-preview', channel: 'staged', keep });
    options.postToPreview({ type: 'glide:clear-text-preview', keep });
    drafts.clear();
    update({ review: { status: 'idle' }, applying: false });
  }

  async function review() {
    if (!drafts.size || state.applying || state.review.status === 'loading') return;
    const pending: Review = { status: 'loading' };
    update({ review: pending });
    try {
      const result = await options.requestPreview([...drafts.values()].map(draft => draft.edit));
      if (state.review !== pending) return;
      update({ review: result.success ? { status: 'ready', files: result.files } : { status: 'error', error: result.error } });
    } catch (error) {
      if (state.review === pending) update({ review: { status: 'error', error: errorMessage(error) } });
    }
  }

  function errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }

  async function apply() {
    if (state.applying || state.review.status !== 'ready' || !state.review.files.length) return;
    const edits = [...drafts.values()].map(draft => draft.edit);
    update({ applying: true });
    try {
      await options.apply(edits);
      clear(true);
    } catch (error) {
      update({ review: { status: 'error', error: errorMessage(error) }, applying: false });
    }
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setMode(mode: Mode) {
      if (!drafts.size && !state.applying) update({ mode });
    },
    stage, review, apply, replay,
    discard() {
      if (!state.applying && drafts.size) clear(false);
    },
  };
}

export type StagedChanges = ReturnType<typeof createStagedChanges>;
