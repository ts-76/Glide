import { camelToKebab, editorShortcut, trustedWindowMessage, MAX_STAGED_FILES, MAX_STAGED_OPERATIONS, type InspectorRule, type EditorShortcut, type PreviewSizing, type SourcePreviewResult, type WorkbenchDrag, type CanvasPlacement } from '@srivarsank/core';
import { createMutationTransport } from '../mutation-transport.js';
import { createSourceMapping, type SelectionRemap } from '../source-mapping.js';
import type { ReactEditorConfig } from '../react-editor-html.js';
import { canReparentLayer } from './layer-reorder.js';
import { createStagedChanges, type StagedEdit } from './staged.js';
import { sizeStyles, type SizeAxis, type SizeMode } from './sizing.js';

export type StyleProperty = 'width' | 'height' | 'paddingTop' | 'paddingRight' | 'paddingBottom' | 'paddingLeft'
  | 'marginTop' | 'marginRight' | 'marginBottom' | 'marginLeft'
  | 'display' | 'flexDirection' | 'flexWrap' | 'justifyContent' | 'alignItems' | 'rowGap' | 'columnGap'
  | 'flexGrow' | 'flexShrink' | 'flexBasis'
  | 'gridTemplateColumns' | 'gridTemplateRows' | 'gridAutoFlow' | 'minWidth' | 'maxWidth' | 'minHeight' | 'maxHeight'
  | 'alignSelf' | 'overflow' | 'borderColor' | 'borderWidth' | 'borderStyle'
  | 'borderTopLeftRadius' | 'borderTopRightRadius' | 'borderBottomRightRadius' | 'borderBottomLeftRadius'
  | 'boxShadow' | 'backgroundImage' | 'fontFamily' | 'letterSpacing' | 'fontStyle' | 'textDecorationLine'
  | 'translate' | 'position' | 'top' | 'right' | 'bottom' | 'left' | 'fontSize' | 'fontWeight' | 'lineHeight' | 'textAlign' | 'color' | 'backgroundColor' | 'borderRadius' | 'opacity';

export interface Layer {
  id: string;
  instanceId: string;
  name: string;
  text?: string;
  className?: string;
  autoLayout?: boolean;
  children: Layer[];
}

export interface Selection {
  instanceId: string;
  source: string;
  previewSource: string;
  styles: Partial<Record<StyleProperty, string>>;
  sizing: PreviewSizing;
  size: Record<SizeAxis, number>;
  rect: { x: number; y: number; width: number; height: number } | null;
  tag: string;
  text?: string;
  textEditable: boolean;
  sharedInstances: number;
}

export interface EditorSnapshot {
  connection: 'connecting' | 'ready' | 'disconnected';
  layers: Layer[];
  selection: Selection | null;
  selectedIds: string[];
  selectedStyles: Record<string, Selection['styles']>;
  hovered: string | null;
  previewReady: boolean;
  previewPath: string;
  previewScroll: { x: number; y: number };
  title: string;
  interacting: boolean;
  sourceReady: boolean;
  removableAutoLayout: boolean;
  canUndo: boolean;
  canRedo: boolean;
  saving: boolean;
  stagedMode: boolean;
  hasDraft: boolean;
  error: string | null;
  actionError: string | null;
}

type HistoryAction = 'undo' | 'redo';
export interface InspectorSource {
  file: string;
  digest: string;
  declarations: Record<string, string>;
  textEditable?: boolean;
}

export interface CssDestination {
  rule: InspectorRule;
  source: InspectorSource;
}

type AnnotationPoint = { x: number; y: number; source?: string; label?: string };
type InspectorResponse = { rules?: InspectorRule[]; styles?: InspectorSource; point?: AnnotationPoint };

type ChangedFile = { path: string; newDigest: string };
type Applied = (remaps: SelectionRemap[], files: ChangedFile[]) => void;
export type LayerDropPosition = 'before' | 'after' | 'inside';
export interface LayerMove {
  id: string;
  source: string;
  layers: Layer[];
  revision: Promise<string | undefined>;
}

export function canEditCanvasSelection(snapshot: EditorSnapshot, target: Selection | null): target is Selection {
  return !!target && snapshot.previewReady && snapshot.connection === 'ready'
    && snapshot.sourceReady && !snapshot.saving && !snapshot.interacting
    && snapshot.selectedIds.length === 1 && snapshot.selection?.sharedInstances === 1
    && snapshot.selection.instanceId === target.instanceId && snapshot.selection.source === target.source;
}

function layerPath(layers: Layer[], id: string): Layer[] | null {
  for (const layer of layers) {
    if (layer.instanceId === id) return [layer];
    const branch = layerPath(layer.children, id);
    if (branch) return [layer, ...branch];
  }
  return null;
}

export function createEditorSession(config: ReactEditorConfig, location: Location) {
  const preview = new URL(config.previewUrl, location.origin);
  if (config.hosted && ['127.0.0.1', '[::1]'].includes(preview.hostname)) preview.hostname = 'localhost';
  const socketUrl = new URL(config.hosted ? '/__glide/ws' : '/', location.href);
  socketUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const mapping = createSourceMapping();
  const digests = new Map<string, string>();
  const aliases = new Map<string, string>();
  const requested = new Set<string>();
  const sourceReads = new Map<string, (digest?: string) => void>();
  const restoredFiles = new Set<string>();
  const listeners = new Set<() => void>();
  const canvasDragListeners = new Set<(event: WorkbenchDrag) => void>();
  const inspectorReads = new Map<string, {
    finish(data?: InspectorResponse & { error?: string }): void;
    channel: 'preview' | 'server';
  }>();
  const landingQueries = new Map<string, (placement?: CanvasPlacement) => void>();
  let frame: HTMLIFrameElement | null = null;
  let socket: WebSocket | null = null;
  let remapsWaitingForRender: SelectionRemap[][] = [];
  let held: MessageEvent[] = [];
  let replayStaged = false;
  const sourcePreviews = new Map<string, { finish(result?: SourcePreviewResult): void }>();
  let treeSignature = '';
  let restoreIndex: number | undefined;
  let selectAfterRender: { source: string; parent: boolean } | undefined;
  let layerSelection: { source: string; instanceId: string; expires: number } | undefined;
  let pending: {
    id: string;
    applied: Applied;
    history: boolean;
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  let snapshot: EditorSnapshot = {
    connection: 'connecting', layers: [], selection: null, selectedIds: [], selectedStyles: {}, hovered: null,
    previewReady: false, previewPath: '/', previewScroll: { x: 0, y: 0 }, title: 'Live preview', interacting: false,
    sourceReady: false, removableAutoLayout: false, canUndo: false, canRedo: false,
    saving: false, stagedMode: false, hasDraft: false, error: null, actionError: null,
  };

  function update(change: Partial<EditorSnapshot>) {
    const wasMultiple = snapshot.selectedIds.length > 1;
    snapshot = { ...snapshot, ...change };
    if (change.selectedIds) {
      snapshot = { ...snapshot, selectedStyles: Object.fromEntries(change.selectedIds.flatMap(id => {
        const styles = snapshot.selectedStyles[id];
        return styles ? [[id, styles]] : [];
      })) };
    }
    if (wasMultiple !== (snapshot.selectedIds.length > 1)) syncOverlayMode();
    listeners.forEach(listener => listener());
  }

  function syncOverlayMode() {
    sendToPreview({ type: 'glide:workbench-overlay', multiple: snapshot.selectedIds.length > 1 });
  }

  const send = (message: object) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };
  const sendToPreview = (message: object) => frame?.contentWindow?.postMessage(message, preview.origin);

  function previewBatch(edits: StagedEdit[]): Promise<SourcePreviewResult> {
    return new Promise((resolve, reject) => {
      if (snapshot.connection !== 'ready') {
        reject(new Error('Reconnect to Glide to review changes.'));
        return;
      }
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => finish(), 12000);
      function finish(result?: SourcePreviewResult) {
        clearTimeout(timer);
        sourcePreviews.delete(requestId);
        if (result) resolve(result);
        else reject(new Error('Glide did not return the source preview. Try reviewing the changes again.'));
      }
      sourcePreviews.set(requestId, { finish });
      send({ type: 'preview-batch', requestId, edits });
    });
  }

  function readInspector(channel: 'preview' | 'server', message: object) {
    return new Promise<InspectorResponse>((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => finish(), 3000);
      function finish(data?: InspectorResponse & { error?: string }) {
        clearTimeout(timer);
        inspectorReads.delete(requestId);
        if (data && !data.error) resolve(data);
        else reject(new Error(data?.error?.replace(/^[A-Z_]+: /, '') || 'Glide could not read the style source.'));
      }
      inspectorReads.set(requestId, { channel, finish });
      (channel === 'preview' ? sendToPreview : send)({ ...message, requestId });
    });
  }

  function receiveInspector(channel: 'preview' | 'server', data: any) {
    const request = inspectorReads.get(data.requestId);
    if (request?.channel === channel) request.finish(data);
  }

  const staged = createStagedChanges({
    postToPreview: sendToPreview,
    requestPreview: previewBatch,
    apply: edits => submit({ type: 'batch-edit', edits }, () => {}),
    onChange: state => update({ stagedMode: state.mode === 'staged', hasDraft: state.count > 0 }),
  });

  function setInteractionMode(enabled: boolean) {
    update({ interacting: enabled, hovered: null });
    sendToPreview({ type: 'glide:set-interaction-mode', enabled });
  }
  const normalize = (file: string) => file.replaceAll('\\', '/');
  const canonical = (file: string) => aliases.get(normalize(file)) || normalize(file);

  function sourceRef(value: string) {
    const parsed = mapping.parse(value);
    return parsed ? { ...parsed, file: canonical(parsed.file) } : null;
  }

  function liveSource(value: string) {
    const ref = sourceRef(value);
    if (!ref) return value;
    const source = `${ref.file}:${ref.line}:${ref.column}` + (ref.hash ? ':' + ref.hash : '');
    return remapsWaitingForRender.reduce((current, remaps) => mapping.remap(current, remaps), source);
  }

  function findLayers(nodes: Layer[], source: string, priorRender = false): Layer[] {
    const ref = sourceRef(source);
    if (!ref) return [];
    const matches = (node: Layer) => {
      const target = sourceRef(priorRender ? liveSource(node.id) : node.id);
      return target?.file === ref.file && target.line === ref.line && target.column === ref.column;
    };
    return nodes.flatMap(node => [...(matches(node) ? [node] : []), ...findLayers(node.children, source, priorRender)]);
  }

  function requestSource(file: string) {
    if (snapshot.connection !== 'ready' || requested.has(file)) return;
    requested.add(file);
    send({ type: 'get-tree', file });
  }

  function layerRevision(file: string) {
    const cached = digests.get(file);
    if (cached) return Promise.resolve(cached);
    sourceReads.get(file)?.();
    return new Promise<string | undefined>(resolve => {
      const complete = (digest?: string) => {
        clearTimeout(timer);
        sourceReads.delete(file);
        resolve(digest);
      };
      const timer = setTimeout(() => {
        requested.delete(file);
        complete();
      }, 3000);
      sourceReads.set(file, complete);
      requestSource(file);
    });
  }

  function refreshMapping() {
    const source = snapshot.selection && sourceRef(snapshot.selection.source);
    const digest = source && !restoredFiles.has(source.file) && digests.get(source.file);
    if (snapshot.sourceReady !== !!digest) update({ sourceReady: !!digest });
    const selection = snapshot.selection;
    const removableAutoLayout = !!selection && snapshot.selectedIds.length === 1 && selection.sharedInstances === 1
      && layerPath(snapshot.layers, selection.instanceId)?.at(-1)?.autoLayout === true;
    if (snapshot.removableAutoLayout !== removableAutoLayout) update({ removableAutoLayout });
    if (source && !digest && !restoredFiles.has(source.file)) requestSource(source.file);
  }

  function finish(error?: string) {
    const write = pending;
    if (!write) return;
    pending = null;
    clearTimeout(write.timer);
    update({ saving: false });
    if (error) write.reject(new Error(error));
    else write.resolve();
    const messages = held;
    held = [];
    messages.forEach(receivePreview);
  }

  const transport = createMutationTransport({
    send: value => { if (socket?.readyState === WebSocket.OPEN) socket.send(value); },
    digest: file => digests.get(canonical(file)),
    currentFile: () => snapshot.selection ? sourceRef(snapshot.selection.source)?.file ?? null : null,
    id: () => crypto.randomUUID(),
    error: finish,
    stale: files => {
      files.forEach(file => { digests.delete(canonical(file)); requestSource(canonical(file)); });
      refreshMapping();
    },
    mapping,
  });

  function receiveServer(event: MessageEvent) {
    const message = JSON.parse(event.data);
    if (message.type === 'authenticated') {
      update({ connection: 'ready', error: null });
      transport.connected();
      send({ type: 'GET_HISTORY' });
      refreshMapping();
    } else if (message.type === 'HISTORY_UPDATE' && Number.isInteger(message.currentIndex) && Array.isArray(message.stack)) {
      update({ canUndo: message.currentIndex >= 0, canRedo: message.currentIndex < message.stack.length - 1 });
    } else if (message.type === 'tree') {
      const requestedFile = message.requestedFile ?? (message.error ? message.file : undefined);
      const complete = requestedFile && sourceReads.get(requestedFile);
      if (requestedFile) requested.delete(requestedFile);
      if (typeof message.file === 'string' && typeof message.digest === 'string') {
        if (requestedFile) aliases.set(normalize(requestedFile), normalize(message.file));
        digests.set(canonical(message.file), message.digest);
        if (complete) complete(message.digest);
        refreshMapping();
      } else {
        if (complete) complete();
        if (snapshot.selection && sourceRef(snapshot.selection.source)?.file === requestedFile) {
          update({ sourceReady: false, error: message.error });
        }
      }
    } else if (message.type === 'inspector-style-source') {
      receiveInspector('server', message);
    } else if (message.type === 'source-preview' && typeof message.requestId === 'string') {
      sourcePreviews.get(message.requestId)?.finish(message);
    } else if (message.type === 'status' && pending && message.transactionId === pending.id) {
      if (message.success) {
        const files: ChangedFile[] = message.changedFiles || [];
        for (const file of files) digests.set(canonical(file.path), file.newDigest);
        const remaps = message.selectionRemaps || [];
        if (remaps.length) remapsWaitingForRender.push(remaps);
        const selection = snapshot.selection;
        if (selection) update({ selection: { ...selection, source: mapping.remap(selection.source, remaps) } });
        pending.applied(remaps, files);
        refreshMapping();
      }
      transport.accept(message);
      finish(message.success ? undefined : message.error || 'Glide could not save the change.');
    } else if (message.type === 'annotation-source-changed' && Array.isArray(message.files)) {
      for (const file of message.files) if (typeof file === 'string') digests.delete(canonical(file));
      refreshMapping();
      update({});
    } else if (message.type === 'style-file-changed' && typeof message.file === 'string') {
      digests.delete(canonical(message.file));
      update({});
    } else if (message.type === 'scene_update' && !pending && typeof message.file === 'string') {
      digests.delete(canonical(message.file));
      refreshMapping();
    }
  }

  function receivePreview(event: MessageEvent) {
    if (!trustedWindowMessage(event, frame?.contentWindow, preview.href)) return;
    const data = event.data;
    if (data.type === 'glide:annotation-viewport' && typeof data.path === 'string' && /^\/(?!\/)/.test(data.path)
        && Number.isFinite(data.x) && Number.isFinite(data.y)) {
      const previewPath = data.path.replace(/^\/__glide_proxy__(?=\/|$)/, '') || '/';
      if (snapshot.previewPath !== previewPath || snapshot.previewScroll.x !== data.x || snapshot.previewScroll.y !== data.y) {
        update({ previewPath, previewScroll: { x: data.x, y: data.y } });
      }
      return;
    }
    if (data.type === 'glide:inspector-rules-result' || data.type === 'glide:annotation-point-result') {
      receiveInspector('preview', data);
      return;
    }
    if (pending && (pending.history || held.length || (data.type === 'glide:dom-tree' && data.rendered))
        && ['glide:ready', 'glide:dom-tree', 'glide:overlay', 'glide:clear-selection'].includes(data.type)) {
      held.push(event);
      return;
    }
    if (data.type === 'glide:ready') {
      replayStaged = true;
      const selected = snapshot.selection;
      // The bridge assigns new identities on a full iframe reload. Restore the same source occurrence.
      restoreIndex = selected && !selectAfterRender ? Math.max(0, findLayers(snapshot.layers, selected.source, true)
        .findIndex(layer => layer.instanceId === selected.instanceId)) : undefined;
      update({
        previewReady: true, hovered: null, sourceReady: false, selectedIds: [],
        title: (typeof data.title === 'string' && data.title.trim().slice(0, 120)) || 'Live preview',
      });
      sendToPreview({ type: 'glide:enable-editor-shortcuts' });
      syncOverlayMode();
      if (snapshot.interacting) sendToPreview({ type: 'glide:set-interaction-mode', enabled: true });
    } else if (data.type === 'glide:dom-tree' && Array.isArray(data.tree)) {
      if (data.rendered) {
        remapsWaitingForRender = [];
        restoredFiles.clear();
      }
      const signature = JSON.stringify(data.tree);
      if (signature !== treeSignature) {
        treeSignature = signature;
        const selection = snapshot.selection;
        const sharedInstances = selection ? findLayers(data.tree, selection.source, true).length : 0;
        update({
          layers: data.tree,
          ...(selection && sharedInstances !== selection.sharedInstances ? { selection: { ...selection, sharedInstances } } : {}),
        });
        refreshMapping();
      }
      if (replayStaged && data.rendered && data.tree.length) {
        replayStaged = false;
        if (!staged.getSnapshot().applying) staged.replay((source, knownInstance) => {
          const matches = findLayers(data.tree, source);
          return matches.length === 1 ? matches[0].instanceId : matches.find(layer => layer.instanceId === knownInstance)?.instanceId;
        });
      }
      if (data.rendered && selectAfterRender) {
        const anchor = findLayers(data.tree, selectAfterRender.source)[0];
        const layer = anchor && selectAfterRender.parent ? layerPath(data.tree, anchor.instanceId)?.at(-2) : anchor;
        if (layer) {
          selectAfterRender = undefined;
          sendToPreview({ type: 'glide:select-element-by-id', id: layer.id, instanceId: layer.instanceId });
        }
      }
      if (data.rendered && layerSelection && Date.now() <= layerSelection.expires) {
        // A click can arrive as Vite replaces the frame, before the new instance list is available.
        // Retry a distinct authored target once per rendered instance. Shift-click is never replayed.
        const source = layerSelection.source;
        const matches = findLayers(data.tree, source).filter(layer => liveSource(layer.id) === source);
        if (matches.length === 1 && matches[0].instanceId !== layerSelection.instanceId) {
          const [layer] = matches;
          layerSelection.instanceId = layer.instanceId;
          restoreIndex = undefined;
          sendToPreview({ type: 'glide:select-element-by-id', id: layer.id, instanceId: layer.instanceId, scrollIntoView: true });
          return;
        }
      }
      if (restoreIndex !== undefined && snapshot.selection && data.tree.length) {
        const layer = findLayers(data.tree, snapshot.selection.source)[restoreIndex];
        if (layer) {
          restoreIndex = undefined;
          sendToPreview({ type: 'glide:select-element-by-id', id: layer.id, instanceId: layer.instanceId });
        }
      }
    } else if (data.type === 'glide:overlay' && typeof data.instanceId === 'string') {
      if (data.isHover) {
        if (snapshot.hovered !== data.instanceId) update({ hovered: data.instanceId });
        return;
      }
      if (typeof data.source !== 'string' || !data.computedStyles) return;
      if (selectAfterRender && data.refresh) return;
      restoreIndex = undefined;
      const source = liveSource(data.source);
      const file = sourceRef(source)?.file;
      if (file && restoredFiles.has(file)) return;
      if (!data.refresh) layerSelection = undefined;
      const selectedIds = data.isShift || data.refresh
        ? [...new Set([...snapshot.selectedIds, data.instanceId])] : [data.instanceId];
      const rect = data.rect;
      update({ selection: {
        instanceId: data.instanceId, source, previewSource: data.source, styles: data.computedStyles,
        sizing: data.sizing ?? { mainAxis: null, width: '', height: '', flexGrow: '', flexBasis: '' },
        size: { width: rect?.width ?? 0, height: rect?.height ?? 0 },
        rect: rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ? rect : null,
        tag: typeof data.computedStyles.tagName === 'string' ? data.computedStyles.tagName : 'Element',
        text: typeof data.textContent === 'string' ? data.textContent : undefined,
        textEditable: data.textEditable === true,
        sharedInstances: findLayers(snapshot.layers, source, true).length,
      }, selectedIds, selectedStyles: { ...snapshot.selectedStyles, [data.instanceId]: data.computedStyles },
        error: null, ...(data.refresh ? {} : { actionError: null }) });
      refreshMapping();
    } else if (data.type === 'glide:clear-selection') {
      restoreIndex = undefined;
      update({ selection: null, selectedIds: [], sourceReady: false, removableAutoLayout: false, actionError: null });
    } else if (data.type === 'glide:element-deselected') {
      const selectedIds = snapshot.selectedIds.filter(id => id !== data.instanceId);
      const wasPrimary = snapshot.selection?.instanceId === data.instanceId;
      update({ selectedIds, actionError: null, ...(wasPrimary ? { selection: null, sourceReady: false } : {}) });
      refreshMapping();
    } else if (data.type === 'glide:workbench-landings-result' && typeof data.requestId === 'string') {
      landingQueries.get(data.requestId)?.(Array.isArray(data.candidates)
        ? { candidates: data.candidates.slice(0, 12), absolute: data.absolute } : undefined);
    } else if (data.type === 'glide:workbench-drag') {
      if (['start', 'move', 'end', 'cancel'].includes(data.phase) && typeof data.instanceId === 'string'
          && Number.isInteger(data.pointerId) && Number.isFinite(data.clientX) && Number.isFinite(data.clientY)
          && typeof data.altKey === 'boolean') {
        canvasDragListeners.forEach(listener => listener(data));
      }
    } else if (data.type === 'glide:inline-text-edit') {
      if (typeof data.source === 'string' && typeof data.value === 'string'
          && typeof data.instanceId === 'string' && typeof data.previousValue === 'string') {
        void saveCanvasText(data);
      }
    } else if (data.type === 'glide:editor-shortcut') {
      if (data.action === 'auto-layout' || data.action === 'undo' || data.action === 'redo') runShortcut(data.action);
    } else if (data.type === 'glide:element-hover-exit') update({ hovered: null });
  }

  function submit(message: object, applied: Applied, history = false): Promise<void> {
    return new Promise((resolve, reject) => {
      if (snapshot.connection !== 'ready' || pending) {
        reject(new Error('Glide is disconnected or another change is saving.'));
        return;
      }
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        finish('Glide did not confirm the save. Reload the editor to check the current source.');
        socket?.close();
      }, 12000);
      pending = { id, applied, history, resolve, reject, timer };
      update({ saving: true });
      transport.send(JSON.stringify({ ...message, transactionId: id }));
    });
  }

  function selectedEdit(target: Selection) {
    const ref = snapshot.selection?.instanceId === target.instanceId && sourceRef(snapshot.selection.source);
    const digest = ref && digests.get(ref.file);
    if (!ref || !digest || !snapshot.sourceReady) throw new Error('The selected source is unavailable.');
    return { ...ref, expectedDigest: digest };
  }

  async function mutate(target: Selection, change: object, applied: Applied) {
    return submit({ type: 'edit', ...selectedEdit(target), change }, applied);
  }

  async function editProperties(target: Selection, change: StagedEdit['change'], applied: Applied, originalText?: string) {
    if (snapshot.stagedMode) {
      if (target.sharedInstances !== 1) throw new Error('Select a layer with its own source to stage edits.');
      const edit = { ...selectedEdit(target), change };
      await staged.stage(edit, { source: target.previewSource, instanceId: target.instanceId, originalText });
      return;
    }
    await mutate(target, change, applied);
  }

  function validateStyles(styles: Partial<Record<StyleProperty, string>>) {
    if (!Object.entries(styles).every(([property, value]) => CSS.supports(camelToKebab(property), value))) {
      throw new Error('Enter a valid CSS value.');
    }
  }

  async function writeStyles(target: Selection, styles: Partial<Record<StyleProperty, string>>) {
    validateStyles(styles);
    return editProperties(target, { type: 'style', value: styles, authoringRepresentation: 'inline' }, () => {
      const selection = snapshot.selection;
      if (selection?.instanceId === target.instanceId) {
        const sizing = { ...selection.sizing };
        for (const key of ['width', 'height', 'flexGrow', 'flexBasis'] as const) {
          if (styles[key] !== undefined) sizing[key] = styles[key];
        }
        update({ selection: { ...selection, sizing, styles: { ...selection.styles, ...styles } } });
      }
    });
  }

  async function styleRules(target: Selection) {
    const { rules } = await readInspector('preview', { type: 'glide:inspector-rules', instanceId: target.instanceId });
    return Array.isArray(rules) ? rules.slice(0, 60) : [];
  }

  async function readInlineStyles(target: Selection) {
    const ref = selectedEdit(target);
    const { styles } = await readInspector('server', { type: 'inspect-inline-styles', ...ref });
    if (!styles) throw new Error('Glide could not read the element’s inline styles.');
    return styles;
  }

  function inlineValues(target: Selection) {
    const ref = sourceRef(target.source);
    return ref ? staged.inlineValues(ref) : {};
  }

  async function readCssRule(rule: InspectorRule): Promise<CssDestination> {
    const { styles } = await readInspector('server', { type: 'inspect-css-rule', ...rule });
    if (!styles) throw new Error('Glide could not read this CSS rule.');
    digests.set(canonical(styles.file), styles.digest);
    return { rule, source: styles };
  }

  function cssValues(destination: CssDestination) {
    const { source, rule } = destination;
    return { ...source.declarations, ...staged.cssValues(source.file, rule.selector, rule.media) };
  }

  async function writeCssStyles(target: Selection, destination: CssDestination, styles: Partial<Record<StyleProperty, string>>) {
    selectedEdit(target);
    validateStyles(styles);
    const { rule: { selector, media }, source } = destination;
    const edits: StagedEdit[] = Object.entries(styles).map(([property, value]) => ({
      file: source.file, expectedDigest: source.digest, line: 1, column: 1,
      change: { type: 'css-rule', value: { selector, media, property: camelToKebab(property), value } },
    }));
    if (snapshot.stagedMode) staged.stageMany(edits.map(edit => ({ edit })));
    else await submit({ type: 'batch-edit', edits }, () => {});
  }

  function resetInlineStyle(target: Selection, property: StyleProperty) {
    return editProperties(target, { type: 'remove-style', value: [property] }, () => {
      if (snapshot.selection?.instanceId === target.instanceId) {
        sendToPreview({ type: 'glide:refresh-inspector-selection', instanceId: target.instanceId });
      }
    });
  }

  async function writeSelectedStyles(ids: string[], styles: Partial<Record<StyleProperty, string>>) {
    validateStyles(styles);
    if (ids.length < 2 || ids.length > MAX_STAGED_OPERATIONS) {
      throw new Error(`Select 2–${MAX_STAGED_OPERATIONS} editable layers.`);
    }
    const entries = ids.map(id => {
      const layer = layerPath(snapshot.layers, id)?.at(-1);
      const ref = layer && sourceRef(liveSource(layer.id));
      if (!layer || !ref || findLayers(snapshot.layers, liveSource(layer.id), true).length !== 1) {
        throw new Error('Each selected layer needs its own editable source.');
      }
      return { layer, ref };
    });
    const files = [...new Set(entries.map(({ ref }) => ref.file))];
    if (files.length > MAX_STAGED_FILES) throw new Error(`Select layers in up to ${MAX_STAGED_FILES} files.`);
    await Promise.all(files.map(layerRevision));
    if (snapshot.saving || snapshot.interacting || snapshot.connection !== 'ready'
        || ids.length !== snapshot.selectedIds.length || ids.some(id => !snapshot.selectedIds.includes(id))) {
      throw new Error('The selection changed before Glide could save. Try again.');
    }
    const changes = entries.map(({ layer, ref }) => {
      const expectedDigest = digests.get(canonical(ref.file));
      const liveLayer = layerPath(snapshot.layers, layer.instanceId)?.at(-1);
      if (!expectedDigest || !liveLayer || liveSource(layer.id) !== liveSource(liveLayer.id)) {
        throw new Error('The selected source changed before saving. Try again.');
      }
      const edit: StagedEdit = { ...ref, file: canonical(ref.file), expectedDigest,
        change: { type: 'style', value: styles, authoringRepresentation: 'inline' } };
      return { edit, target: { source: liveLayer.id, instanceId: liveLayer.instanceId } };
    });
    if (snapshot.stagedMode) {
      staged.stageMany(changes);
    } else {
      await submit({ type: 'batch-edit', edits: changes.map(({ edit }) => edit) }, () => {
        const selectedStyles = { ...snapshot.selectedStyles };
        for (const id of ids) selectedStyles[id] = { ...selectedStyles[id], ...styles };
        update({ selectedStyles });
      });
    }
  }

  function batchStyle(instanceId: string, property: StyleProperty) {
    const layer = layerPath(snapshot.layers, instanceId)?.at(-1);
    const ref = layer && sourceRef(liveSource(layer.id));
    return (ref ? staged.inlineValues(ref)[property] : undefined) ?? snapshot.selectedStyles[instanceId]?.[property];
  }

  function reportActionError(actionError: string | null) {
    update({ actionError });
  }

  function setCanvasStylePreview(target: Selection, styles?: Partial<Record<StyleProperty, string>>) {
    const identity = { sourceId: target.previewSource, instanceId: target.instanceId, channel: 'canvas' };
    if (!styles) sendToPreview({ type: 'glide:clear-preview', ...identity });
    else if (canEditCanvasSelection(snapshot, target)) {
      sendToPreview({ type: 'glide:preview-style', ...identity, styles });
    }
  }

  function writeText(target: Selection, value: string, originalText?: string, wholeLiteral = false) {
    return editProperties(target, { type: 'text', value, wholeLiteral }, () => {
      const selection = snapshot.selection;
      if (selection?.instanceId === target.instanceId) update({ selection: { ...selection, text: value } });
    }, originalText);
  }

  async function saveCanvasText(edit: { source: string; instanceId: string; value: string; previousValue: string }) {
    const { selection } = snapshot;
    try {
      if (!canEditCanvasSelection(snapshot, selection) || selection.instanceId !== edit.instanceId
          || selection.source !== liveSource(edit.source)
          || findLayers(snapshot.layers, selection.source, true).length !== 1) {
        throw new Error('Select a text layer with its own editable source.');
      }
      reportActionError(null);
      if (!snapshot.stagedMode) {
        sendToPreview({ type: 'glide:optimistic-text', source: edit.source, instanceId: edit.instanceId, value: edit.value });
      }
      await writeText(selection, edit.value, edit.previousValue);
    } catch (error) {
      sendToPreview({ type: 'glide:optimistic-text', source: edit.source, instanceId: edit.instanceId, value: edit.previousValue });
      reportActionError((error instanceof Error ? error.message : 'Glide could not save the text.').replace(/^[A-Z_]+: /, ''));
    }
  }

  async function addAutoLayout() {
    const { selection, layers, selectedIds } = snapshot;
    if (!selection || !snapshot.sourceReady || snapshot.saving || snapshot.interacting || snapshot.hasDraft) return;
    update({ actionError: null });
    try {
      const paths = selectedIds.map(id => layerPath(layers, id)).filter(path => path !== null);
      const layer = paths[0]?.at(-1);
      if (!layer || paths.length !== selectedIds.length) throw new Error('Select an authored layer.');
      if (selectedIds.length === 1 && layer.children.length && !/^(svg|table|select)$/.test(selection.tag)) {
        if (!selection.styles.display?.includes('flex')) await writeStyles(selection, { display: 'flex', flexDirection: 'column' });
        return;
      }
      const parent = paths[0]?.at(-2);
      if (!parent || paths.some(path => path?.at(-2) !== parent)) {
        throw new Error('Select adjacent layers under the same parent to add auto layout.');
      }
      const sources = paths.map(path => liveSource(path[path.length - 1].id));
      const file = sourceRef(selection.source)?.file;
      if (sources.some(source => !file || sourceRef(source)?.file !== file)) {
        throw new Error('Select layers with editable source in the same file.');
      }
      if (sources.some(source => findLayers(layers, source, true).length !== 1)) {
        throw new Error('Repeated layers share source code. Select their container to add auto layout.');
      }
      const anchor = selection.source;
      await mutate(selection, { type: 'auto-layout', sources, direction: 'column' }, remaps => {
        selectAfterRender = { source: mapping.remap(anchor, remaps), parent: true };
      });
    } catch (error) {
      update({ actionError: (error instanceof Error ? error.message : 'Glide could not add auto layout.').replace(/^[A-Z_]+: /, '') });
    }
  }

  async function removeAutoLayout() {
    const { selection, layers, removableAutoLayout } = snapshot;
    if (!selection || !removableAutoLayout || !snapshot.sourceReady || snapshot.saving || snapshot.interacting || snapshot.hasDraft) return;
    const path = layerPath(layers, selection.instanceId);
    const file = sourceRef(selection.source)?.file;
    const candidates = [...(path?.at(-1)?.children ?? []), path?.at(-2)];
    const replacement = candidates.find(layer => layer && sourceRef(layer.id)?.file === file);
    const replacementSource = replacement && liveSource(replacement.id);
    update({ actionError: null });
    try {
      await mutate(selection, { type: 'remove-auto-layout' }, remaps => {
        if (replacementSource) {
          selectAfterRender = { source: mapping.remap(replacementSource, remaps), parent: false };
        }
        restoreIndex = undefined;
        update({ selection: null, selectedIds: [], sourceReady: false, removableAutoLayout: false });
        sendToPreview({ type: 'glide:clear-selection' });
      });
    } catch (error) {
      update({ actionError: (error instanceof Error ? error.message : 'Glide could not remove auto layout.').replace(/^[A-Z_]+: /, '') });
    }
  }

  async function changeHistory(action: HistoryAction) {
    if (!canRunShortcut(action)) return;
    layerSelection = undefined;
    update({ actionError: null });
    try {
      await submit({ type: action }, (_remaps, files) => {
        if (!files.length) return;
        for (const file of files) restoredFiles.add(canonical(file.path));
        // The restored snapshots do not have selection remaps. Discard old source positions.
        remapsWaitingForRender = [];
        restoreIndex = undefined;
        selectAfterRender = undefined;
        update({ selection: null, selectedIds: [], hovered: null, sourceReady: false, removableAutoLayout: false });
        sendToPreview({ type: 'glide:clear-selection' });
      }, true);
    } catch (error) {
      send({ type: 'GET_HISTORY' });
      update({ actionError: (error instanceof Error ? error.message : 'Glide could not restore history.').replace(/^[A-Z_]+: /, '') });
    }
  }

  function prepareLayerMove(id: string): LayerMove | null {
    if (snapshot.connection !== 'ready' || snapshot.saving || snapshot.interacting || snapshot.hasDraft) return null;
    const layer = layerPath(snapshot.layers, id)?.at(-1);
    if (!layer) return null;
    const source = liveSource(layer.id);
    const ref = sourceRef(source);
    if (!ref || restoredFiles.has(ref.file)) return null;
    return { id, source, layers: snapshot.layers, revision: layerRevision(ref.file) };
  }

  async function reorderLayer(move: LayerMove, targetId: string, position: LayerDropPosition,
    flow?: { position: boolean; translate: boolean }) {
    if (move.id === targetId) return;
    update({ actionError: null });
    try {
      const expectedDigest = await move.revision;
      const ref = sourceRef(move.source);
      if (!ref || !expectedDigest || expectedDigest !== digests.get(ref.file)
          || snapshot.layers !== move.layers || restoredFiles.has(ref.file) || snapshot.interacting || snapshot.hasDraft) {
        throw new Error('The preview or source changed. Try dragging the layer again.');
      }
      const from = layerPath(move.layers, move.id);
      const to = layerPath(move.layers, targetId);
      const sourceLayer = from?.at(-1);
      const anchor = to?.at(-1);
      if (!from || !sourceLayer || !to || !anchor || to.some(layer => layer.instanceId === move.id)) {
        throw new Error('Choose a destination outside the moving layer.');
      }
      const inside = position === 'inside';
      const parent = to.at(inside ? -1 : -2);
      const peers = from.at(-2)?.children ?? move.layers;
      const sibling = inside ? undefined : liveSource(anchor.id);
      const reorder = !inside && from.at(-2) === parent;
      const authoredParent = parent && liveSource(parent.id);
      const sources = [move.source];
      if (sibling) sources.push(sibling);
      if (!reorder && authoredParent) sources.push(authoredParent);
      if (sources.some(source => sourceRef(source)?.file !== ref.file || findLayers(move.layers, source, true).length !== 1)) {
        throw new Error('These layers need distinct source elements in the same file.');
      }
      const selected = snapshot.selection;
      const restoreFlowHere = () => selected && selected.instanceId === move.id && flow &&
        (flow.position || flow.translate) ? writeStyles(selected, {
          ...(flow.position && { position: 'static' }), ...(flow.translate && { translate: 'none' }),
        }) : undefined;
      let change;
      if (reorder) {
        const originalIndex = peers.indexOf(sourceLayer);
        const destinationIndex = peers.indexOf(anchor);
        if (destinationIndex - originalIndex === (position === 'before' ? 1 : -1)) return await restoreFlowHere();
        change = { type: 'reorder-sibling', siblingId: sibling, position };
      } else {
        if (!parent || !authoredParent || !canReparentLayer(sourceLayer.name, parent.name)) {
          throw new Error('Choose an editable container for this layer.');
        }
        if (inside && parent === from.at(-2) && peers.at(-1) === sourceLayer) return await restoreFlowHere();
        change = { type: 'reparent', parentId: authoredParent,
          ...(sibling && { siblingId: sibling, position }) };
      }
      await submit({ type: 'edit', ...ref, expectedDigest, change: { ...change, flow } }, remaps => {
        restoreIndex = undefined;
        selectAfterRender = { source: mapping.remap(move.source, remaps), parent: false };
      });
    } catch (error) {
      update({ actionError: (error instanceof Error ? error.message : 'Glide could not move the layer.').replace(/^[A-Z_]+: /, '') });
    }
  }

  function canRunShortcut(action: EditorShortcut) {
    if (snapshot.connection !== 'ready' || snapshot.interacting || snapshot.saving || snapshot.hasDraft) return false;
    return action === 'auto-layout' ? snapshot.sourceReady : action === 'undo' ? snapshot.canUndo : snapshot.canRedo;
  }

  function runShortcut(action: EditorShortcut) {
    if (action === 'auto-layout') void addAutoLayout();
    else void changeHistory(action);
  }

  function onKeyDown(event: KeyboardEvent) {
    const action = editorShortcut(event);
    if (!action || !canRunShortcut(action)) return;
    event.preventDefault();
    runShortcut(action);
  }

  return {
    previewUrl: preview.href,
    async annotationPoint(point?: { x: number; y: number }, instanceId?: string) {
      return (await readInspector('preview', { type: 'glide:annotation-point', point, instanceId })).point;
    },
    scrollToAnnotationPoint(point: { x: number; y: number }) {
      sendToPreview({ type: 'glide:annotation-scroll', x: point.x, y: point.y });
    },
    findAnnotationLayer(source: string) {
      const ref = sourceRef(source);
      if (!ref) return undefined;
      const { file, line, column, hash } = ref;
      const candidates: Layer[] = [];
      function visit(nodes: Layer[]) {
        for (const node of nodes) {
          const target = sourceRef(liveSource(node.id));
          if (target && (target.file === file || target.file.endsWith('/' + file))
              && target.line === line && target.column === column && (!hash || target.hash === hash)) candidates.push(node);
          visit(node.children);
        }
      }
      visit(snapshot.layers);
      return candidates.length === 1 ? candidates[0] : undefined;
    },
    openAnnotationPath(pathname: string) {
      if (!frame || !/^\/(?!\/)/.test(pathname)) return;
      const target = new URL(pathname, preview.origin);
      if (target.origin !== preview.origin) return;
      if (preview.pathname.startsWith('/__glide_proxy__/')) target.pathname = '/__glide_proxy__' + target.pathname;
      update({ previewReady: false });
      frame.src = target.href;
    },
    staged,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => snapshot,
    setInteractionMode,
    addAutoLayout,
    removeAutoLayout,
    changeHistory,
    reportActionError,
    setCanvasStylePreview,
    setCanvasDragTarget(instanceId: string | null, scale: number) {
      sendToPreview({ type: 'glide:workbench-drag-target', instanceId, scale });
    },
    canvasPoint(clientX: number, clientY: number, scale: number) {
      const rect = frame?.getBoundingClientRect();
      return rect && { x: (clientX - rect.left) / scale, y: (clientY - rect.top) / scale };
    },
    selectCanvasPoint(point: { x: number; y: number }, isShift: boolean) {
      sendToPreview({ type: 'glide:workbench-select-point', ...point, isShift });
    },
    canvasPlacement(instanceId: string, point: { x: number; y: number }, measureAbsolute = false) {
      return new Promise<CanvasPlacement | undefined>(resolve => {
        const requestId = crypto.randomUUID();
        const timer = setTimeout(() => complete(), 1200);
        function complete(placement?: CanvasPlacement) {
          clearTimeout(timer);
          landingQueries.delete(requestId);
          resolve(placement);
        }
        landingQueries.set(requestId, complete);
        sendToPreview({ type: 'glide:workbench-landings', instanceId, requestId, measureAbsolute, ...point });
      });
    },
    cancelCanvasDrag(pointerId: number) {
      sendToPreview({ type: 'glide:workbench-drag-cancel', pointerId });
    },
    subscribeCanvasDrag(listener: (event: WorkbenchDrag) => void) {
      canvasDragListeners.add(listener);
      return () => { canvasDragListeners.delete(listener); };
    },
    writeStyles,
    writeText,
    styleRules, readInlineStyles, inlineValues, readCssRule, cssValues, writeCssStyles, resetInlineStyle,
    writeSelectedStyles, batchStyle,
    sourceDigest(file: string) { return digests.get(canonical(file)); },
    prepareLayerMove,
    reorderLayer,
    attachFrame(element: HTMLIFrameElement | null) { frame = element; },
    start() {
      window.addEventListener('message', receivePreview);
      window.addEventListener('keydown', onKeyDown);
      socket = new WebSocket(socketUrl);
      socket.onopen = () => send({ type: 'hello', token: config.token });
      socket.onmessage = receiveServer;
      socket.onclose = () => {
        transport.disconnected();
        sourceReads.forEach(complete => complete());
        sourcePreviews.forEach(request => request.finish());
        landingQueries.forEach(complete => complete());
        inspectorReads.forEach(request => request.finish());
        update({ connection: 'disconnected' });
        finish('Glide disconnected before confirming the save. Reload the editor to check the current source.');
      };
      return () => {
        window.removeEventListener('message', receivePreview);
        window.removeEventListener('keydown', onKeyDown);
        if (socket) {
          socket.onclose = null;
          socket.close();
        }
        sourceReads.forEach(complete => complete());
        sourcePreviews.forEach(request => request.finish());
        landingQueries.forEach(complete => complete());
        inspectorReads.forEach(request => request.finish());
        finish('The editor closed before the save was confirmed.');
      };
    },
    select(layer: Layer, isShift = false) {
      if (snapshot.interacting) setInteractionMode(false);
      const source = liveSource(layer.id);
      layerSelection = !isShift && sourceRef(source) && findLayers(snapshot.layers, source, true).length === 1
        ? { source, instanceId: layer.instanceId, expires: Date.now() + 2000 } : undefined;
      sendToPreview({ type: 'glide:select-element-by-id', id: layer.id, instanceId: layer.instanceId, isShift, scrollIntoView: true });
    },
    hover(layer?: Layer) {
      if (snapshot.interacting) return;
      if (layer) sendToPreview({ type: 'glide:hover-element-by-id', id: layer.id, instanceId: layer.instanceId });
      else sendToPreview({ type: 'glide:hover-element-exit' });
    },
    write(target: Selection, property: StyleProperty, value: string) {
      return writeStyles(target, { [property]: value });
    },
    writeSize(target: Selection, axis: SizeAxis, mode: SizeMode) {
      const computed = target.styles[axis];
      const fixed = computed?.endsWith('px') ? computed : Math.max(0, Math.round(target.size[axis])) + 'px';
      return writeStyles(target, sizeStyles(target.sizing, axis, mode, fixed, target.styles.display));
    },
  };
}

export type EditorSession = ReturnType<typeof createEditorSession>;
