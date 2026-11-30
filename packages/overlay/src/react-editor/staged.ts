import { MAX_STAGED_FILES, MAX_STAGED_OPERATIONS, type AppendModuleClassChange, type SourcePreviewFile, type StylexChange, type StyleState, type SourcePreviewResult } from '@srivarsank/core';

type Variant = { group: string; option: string };

export interface StagedEdit {
  file: string;
  expectedDigest: string;
  line: number;
  column: number;
  hash?: string | null;
  newRuleFile?: string;
  change: { type: 'style'; value: Record<string, string>; authoringRepresentation: 'tailwind'; breakpoint?: string; pseudoState?: StyleState; variant?: Variant }
    | StylexChange
    | AppendModuleClassChange
    | { type: 'remove-style'; value: string[]; removeEmptyAttribute?: boolean }
    | { type: 'css-rule'; value: { selector: string; media: string | null; property: string; value: string | null; moveToEnd?: boolean; important?: boolean; createBase?: boolean; createScoped?: boolean; baseOf?: { selector: string; media: string | null } } }
    | { type: 'append-class'; value: string }
    | { type: 'text'; value: string; wholeLiteral?: boolean };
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
      if (change.type === 'text') {
        options.postToPreview({ type: 'glide:optimistic-text', source: target.source, instanceId: target.instanceId,
          value: change.value, channel: 'staged', previousValue: target.originalText });
        // previousValue describes an inline edit already in the DOM. A new frame has its own baseline.
        target.originalText = undefined;
      }
    }
  }

  function keyOf(edit: StagedEdit, kind = edit.change.type) {
    const { change } = edit;
    const scope = change.type === 'css-rule'
      ? [change.value.selector, change.value.media, change.value.property]
      : change.type === 'style' && change.authoringRepresentation === 'tailwind'
        ? ['tailwind', change.breakpoint, change.pseudoState, change.variant?.group, change.variant?.option]
        : change.type === 'stylex' ? [change.variable, change.key, change.condition?.pseudo, change.condition?.media]
          : change.type === 'append-class' ? [change.value]
            : change.type === 'append-module-class' ? [change.value.binding, change.value.key] : [];
    return JSON.stringify([edit.file, edit.line, edit.column, kind, ...scope]);
  }

  function stageMany(entries: { edit: StagedEdit; target?: PreviewTarget }[]) {
    if (state.mode !== 'staged' || state.applying) throw new Error('Wait for the staged save to finish.');
    const next = new Map(drafts);
    const affected = new Set<string>();
    for (const { edit, target } of entries) {
      for (const draft of next.values()) {
        if (draft.edit.file === edit.file && draft.edit.expectedDigest !== edit.expectedDigest) {
          throw new Error('This file changed since staging began. Discard the draft and edit the latest source.');
        }
      }
      const key = keyOf(edit);
      const existing = next.get(key);
      const change = edit.change;
      let nextChange = change;
      if (change.type === 'stylex' && existing?.edit.change.type === 'stylex') {
        nextChange = { ...change, styles: { ...existing.edit.change.styles, ...change.styles } };
      } else if (change.type === 'style' && change.authoringRepresentation === 'tailwind') {
        if (existing?.edit.change.type === 'style') {
          nextChange = { ...change, value: { ...existing.edit.change.value, ...change.value } };
        }
      } else if (change.type === 'remove-style' && existing?.edit.change.type === 'remove-style') {
        nextChange = { ...change, value: [...new Set([...existing.edit.change.value, ...change.value])] };
      } else if (change.type === 'css-rule' && existing?.edit.change.type === 'css-rule') {
        nextChange = { ...change, value: { ...change.value,
          ...(existing.edit.change.value.createBase && { createBase: true, baseOf: existing.edit.change.value.baseOf }),
          ...(existing.edit.change.value.createScoped && { createScoped: true }),
          ...(existing.edit.change.value.moveToEnd && { moveToEnd: true }),
          ...(existing.edit.change.value.important && { important: true }),
        } };
      } else if (change.type === 'css-rule' && (change.value.createBase || change.value.createScoped)
          && [...next.values()].some(({ edit: draft }) => draft.file === edit.file && draft.change.type === 'css-rule'
            && draft.change.value.selector === change.value.selector && draft.change.value.media === change.value.media)) {
        nextChange = { ...change, value: { ...change.value, createBase: undefined, createScoped: undefined, baseOf: undefined } };
      }
      const targets = existing?.targets.filter(item => item.instanceId !== target?.instanceId) ?? [];
      next.set(key, { edit: { ...edit, change: nextChange }, targets: target ? [...targets, { ...target }] : targets });
      affected.add(key);
    }
    const edits = [...next.values()].map(draft => draft.edit);
    if (edits.length > MAX_STAGED_OPERATIONS) {
      throw new Error(`Review up to ${MAX_STAGED_OPERATIONS} staged edits before making more changes.`);
    }
    if (new Set(edits.map(item => item.file)).size > MAX_STAGED_FILES) {
      throw new Error(`Review up to ${MAX_STAGED_FILES} source files before staging another file.`);
    }
    if (new TextEncoder().encode(JSON.stringify(edits)).byteLength > 128 * 1024) {
      throw new Error('Review the current draft before staging more text or styles.');
    }
    drafts.clear();
    for (const [key, draft] of next) {
      drafts.set(key, draft);
      if (affected.has(key)) show(draft);
    }
    update({ review: { status: 'idle' } });
  }

  async function stage(edit: StagedEdit, target: PreviewTarget) {
    stageMany([{ edit, target }]);
  }

  function newRuleNames(ref: Pick<StagedEdit, 'file' | 'line' | 'column'>, stylesheet: string, module: boolean) {
    const used = new Set<string>();
    let own: string | undefined;
    for (const { edit } of drafts.values()) {
      const { change } = edit;
      if (!edit.newRuleFile || (module ? change.type !== 'append-module-class' || edit.newRuleFile !== stylesheet
        : change.type !== 'append-class')) continue;
      const name = change.type === 'append-class' ? change.value
        : change.type === 'append-module-class' ? change.value.key : undefined;
      if (!name) continue;
      if (edit.file === ref.file && edit.line === ref.line && edit.column === ref.column
          && edit.newRuleFile === stylesheet) own = name;
      else used.add(name);
    }
    return { own, used };
  }

  function cssValues(file: string, selector: string, media: string | null) {
    const values: Record<string, string | null> = {};
    for (const { edit } of drafts.values()) {
      const { change } = edit;
      if (edit.file === file && change.type === 'css-rule' && change.value.selector === selector && change.value.media === media) {
        values[change.value.property] = change.value.value;
      }
    }
    return values;
  }

  function inlineValues(edit: Pick<StagedEdit, 'file' | 'line' | 'column'>) {
    const values: Record<string, string | null> = {};
    for (const draft of drafts.values()) {
      if (draft.edit.file !== edit.file || draft.edit.line !== edit.line || draft.edit.column !== edit.column) continue;
      const { change } = draft.edit;
      if (change.type === 'remove-style') for (const property of change.value) values[property] = null;
    }
    return values;
  }

  function tailwindValues(edit: Pick<StagedEdit, 'file' | 'line' | 'column'>, breakpoint?: string, pseudoState?: StyleState, variant?: Variant) {
    const key = keyOf({ ...edit, expectedDigest: '',
      change: { type: 'style', authoringRepresentation: 'tailwind', breakpoint, pseudoState, variant, value: {} } });
    const change = drafts.get(key)?.edit.change;
    return change?.type === 'style' ? change.value : {};
  }

  function stylexValues(edit: Pick<StagedEdit, 'file' | 'line' | 'column'>, source: Pick<StylexChange, 'variable' | 'key'>,
    condition: StylexChange['condition']) {
    const key = keyOf({ ...edit, expectedDigest: '', change: { type: 'stylex', ...source, condition, styles: {} } });
    const change = drafts.get(key)?.edit.change;
    return change?.type === 'stylex' ? change.styles : {};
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
      const result = await options.requestPreview([...drafts.values()].map(({ edit: { newRuleFile: _, ...edit } }) => edit));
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
    const edits = [...drafts.values()].map(({ edit: { newRuleFile: _, ...edit } }) => edit);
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
    stage, stageMany, newRuleNames, cssValues, inlineValues, stylexValues, tailwindValues, review, apply, replay,
    discard() {
      if (!state.applying && drafts.size) clear(false);
    },
  };
}

export type StagedChanges = ReturnType<typeof createStagedChanges>;
