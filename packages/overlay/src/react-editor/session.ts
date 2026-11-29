import { camelToKebab, editorShortcut, trustedWindowMessage, MAX_STAGED_FILES, MAX_STAGED_OPERATIONS, type ComponentOwner, type InspectorRule, type EditorShortcut, type SourcePreviewResult, type WorkbenchDrag, type CanvasPlacement, type StyleSources, type StyleState } from '@srivarsank/core';
import { createMutationTransport } from '../mutation-transport.js';
import { createSourceMapping, type SelectionRemap } from '../source-mapping.js';
import { authoredCssRules, isGeneratedRuleError, destinationReadOnly, importantCssRule, resolveStyleDestination, tailwindScopeOptions, defaultTailwindScope, type DestinationContext } from './style-destinations.js';
import type { EditorConfig } from '../editor-html.js';
import { canReparentLayer } from './layer-reorder.js';
import { createStagedChanges, type StagedEdit } from './staged.js';
import { declarationProperties, inlineDeclarations, inlineOverrides } from './style-cascade.js';
import {
  canEditCanvasSelection, canInsert, insertTools, layerPath, layerShape, structureActions,
  type CssDestination, type EditorSnapshot, type InlineMigrationDestination, type InsertTool, type InspectorSource, type Layer, type LayerDropPosition,
  type LayerMove, type Selection, type StructureAction, type StyleProperty,
} from './editor-model.js';

type Point = { x: number; y: number };
type ContainerHit = Point & { parentId: string; display?: string; own?: Point };
type StructureResult = (layers: Layer[]) => Layer | undefined;
type HistoryAction = 'undo' | 'redo';
type AnnotationPoint = { x: number; y: number; source?: string; label?: string };
type InspectorResponse = { rules?: InspectorRule[]; stylesheets?: string[]; styles?: InspectorSource; point?: AnnotationPoint; sources?: StyleSources };
type ChangedFile = { path: string; newDigest: string };
type Applied = (remaps: SelectionRemap[], files: ChangedFile[]) => void;

export function createEditorSession(config: EditorConfig, location: Location) {
  const preview = new URL(config.previewUrl, location.origin);
  if (config.hosted && ['127.0.0.1', '[::1]'].includes(preview.hostname)) preview.hostname = 'localhost';
  const socketUrl = new URL(config.hosted ? '/__glide/ws' : '/', location.href);
  socketUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const mapping = createSourceMapping();
  const digests = new Map<string, string>();
  const aliases = new Map<string, string>();
  const requested = new Set<string>();
  const sourceReads = new Map<string, (digest?: string) => void>();
  const scopeRevisions = new WeakMap<StyleSources, number>();
  const restoredFiles = new Set<string>();
  const listeners = new Set<() => void>();
  const canvasDragListeners = new Set<(event: WorkbenchDrag) => void>();
  const inspectorReads = new Map<string, {
    finish(data?: InspectorResponse & { error?: string }): void;
    channel: 'preview' | 'server';
  }>();
  const landingQueries = new Map<string, (placement?: CanvasPlacement) => void>();
  const containerQueries = new Map<string, (hit?: ContainerHit) => void>();
  let clipboard: string | undefined;
  // Select the result of a structural edit once the preview shows the edited tree.
  let restoreStructure: { pick: StructureResult; before: string; expires: number } | undefined;
  let insertGesture: object | undefined;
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
  // A right-click on selection chrome that lies over another element opens the menu for that element.
  let menuAfterSelect: { point: Point; expires: number } | undefined;
  let pending: {
    id: string;
    applied: Applied;
    history: boolean;
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  let snapshot: EditorSnapshot = {
    insertTool: null, contextMenu: null, connection: 'connecting', layers: [], selection: null, selectedIds: [], selectedStyles: {}, hovered: null,
    previewReady: false, previewPath: '/', previewScroll: { x: 0, y: 0 }, previewScrolling: false, styleRulesRevision: 0,
    title: 'Live preview', interacting: false,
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

  function readInspector(channel: 'preview' | 'server', message: object, signal?: AbortSignal) {
    return new Promise<InspectorResponse>((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const abort = () => finish({ error: 'Style inspection was canceled.' });
      const timer = setTimeout(() => finish(), 3000);
      function finish(data?: InspectorResponse & { error?: string }) {
        clearTimeout(timer);
        inspectorReads.delete(requestId);
        signal?.removeEventListener('abort', abort);
        if (data && !data.error) resolve(data);
        else reject(new Error(data?.error?.replace(/^(?!GENERATED_RULE:)[A-Z_]+: /, '') || 'Glide could not read the style source.'));
      }
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener('abort', abort, { once: true });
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
    setInsertTool(null);
    update({ interacting: enabled, hovered: null, contextMenu: null });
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

  /**
   * After Undo or Redo the page's stamps for a file are trusted again once they match the restored source:
   * a full reload reports a rendered tree, but hot reload of a change that moved no element reports nothing.
   */
  function releaseRestoredFile(file: string, tree: unknown) {
    if (!restoredFiles.has(file) || !Array.isArray(tree)) return;
    const authored = new Set<string>();
    // Tree ids are `line:L:col:C:hash` with a zero-based column; page stamps use one-based columns.
    const collect = (nodes: { id?: unknown; children?: unknown }[]) => nodes.forEach(node => {
      const position = typeof node.id === 'string' ? /^line:(\d+):col:(\d+)(?::|$)/.exec(node.id) : null;
      if (position) authored.add(`${position[1]}:${Number(position[2]) + 1}`);
      if (Array.isArray(node.children)) collect(node.children);
    });
    collect(tree);
    const stamped: string[] = [];
    const visit = (layers: Layer[]) => layers.forEach(layer => {
      const ref = sourceRef(layer.id);
      if (ref?.file === file) stamped.push(`${ref.line}:${ref.column}`);
      visit(layer.children);
    });
    visit(snapshot.layers);
    if (stamped.length && stamped.every(position => authored.has(position))) {
      restoredFiles.delete(file);
      refreshMapping();
    }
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
      update({ styleRulesRevision: snapshot.styleRulesRevision + 1 });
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
        releaseRestoredFile(canonical(message.file), message.tree);
        if (complete) complete(message.digest);
        refreshMapping();
      } else {
        if (complete) complete();
        if (snapshot.selection && sourceRef(snapshot.selection.source)?.file === requestedFile) {
          update({ sourceReady: false, error: message.error });
        }
      }
    } else if (message.type === 'inspector-style-source' || message.type === 'style-sources') {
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
        if (selection) update({ selection: {
          ...selection, source: mapping.remap(selection.source, remaps),
          owners: selection.owners?.map(owner => ({ ...owner, source: mapping.remap(owner.source, remaps) })),
        } });
        if (clipboard) {
          const ref = sourceRef(clipboard);
          clipboard = ref && message.deletedSourceIds?.includes(`${ref.file}:${ref.line}:${ref.column}`)
            ? undefined : mapping.remap(clipboard, remaps);
        }
        pending.applied(remaps, files);
        update({ styleRulesRevision: snapshot.styleRulesRevision + 1 });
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
      update({ styleRulesRevision: snapshot.styleRulesRevision + 1 });
    } else if (message.type === 'scene_update' && !pending && typeof message.file === 'string') {
      digests.delete(canonical(message.file));
      if (snapshot.selection?.owners?.some(owner => sourceRef(owner.source)?.file === canonical(message.file))) {
        update({ styleRulesRevision: snapshot.styleRulesRevision + 1 });
      }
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
    if (data.type === 'glide:query-result') {
      const hit = data.result;
      containerQueries.get(data.id)?.(typeof hit?.parentId === 'string' && Number.isFinite(hit.x) && Number.isFinite(hit.y) ? hit : undefined);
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
      // The bridge assigns new identities on a full iframe reload. Restore the same source occurrence,
      // unless a structural edit is choosing the layer to select once the new tree renders.
      restoreIndex = selected && !selectAfterRender && !restoringStructure() ? Math.max(0, findLayers(snapshot.layers, selected.source, true)
        .findIndex(layer => layer.instanceId === selected.instanceId)) : undefined;
      update({
        previewReady: true, hovered: null, sourceReady: false, selectedIds: [], contextMenu: null, previewScrolling: false,
        title: (typeof data.title === 'string' && data.title.trim().slice(0, 120)) || 'Live preview',
      });
      sendToPreview({ type: 'glide:enable-editor-shortcuts' });
      syncOverlayMode();
      if (snapshot.interacting) sendToPreview({ type: 'glide:set-interaction-mode', enabled: true });
    } else if (data.type === 'glide:dom-tree' && Array.isArray(data.tree)) {
      if (data.rendered) {
        remapsWaitingForRender = [];
        restoredFiles.clear();
        update({ styleRulesRevision: snapshot.styleRulesRevision + 1 });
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
      if (data.rendered && restoreStructure && Date.now() > restoreStructure.expires) restoreStructure = undefined;
      // Vite's reload reports an empty tree, and a render of the old tree can arrive first. Its sources
      // may already equal remapped ones (after Delete, B takes A's old column), so wait for a changed tree.
      if (data.rendered && restoreStructure && data.tree.length && layerShape(data.tree) !== restoreStructure.before) {
        const layer = restoreStructure.pick(data.tree);
        restoreStructure = undefined;
        restoreIndex = undefined;
        if (layer) sendToPreview({ type: 'glide:select-element-by-id', id: layer.id, instanceId: layer.instanceId });
        return;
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
      // A refresh only updates a layer that is still selected. One sent before a clear arrives after it
      // and must not bring back the selection that a structural edit just cleared.
      if (data.refresh && !snapshot.selectedIds.includes(data.instanceId)) return;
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
        owners: Array.isArray(data.owners) ? data.owners.slice(0, 6).flatMap((owner: ComponentOwner) =>
          typeof owner?.name === 'string' && typeof owner.source === 'string' && owner.source.length <= 2048
            ? [{ name: owner.name, source: liveSource(owner.source), props: owner.props, root: owner.root === true }] : []) : [],
        inlineStyle: typeof data.computedStyles.inlineStyle === 'string' ? data.computedStyles.inlineStyle : undefined,
        sizing: data.sizing ?? { mainAxis: null, width: '', height: '', flexGrow: '', flexBasis: '' },
        size: { width: rect?.width ?? 0, height: rect?.height ?? 0 },
        rect: rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ? rect : null,
        tag: typeof data.computedStyles.tagName === 'string' ? data.computedStyles.tagName : 'Element',
        text: typeof data.textContent === 'string' ? data.textContent : undefined,
        textEditable: data.textEditable === true,
        sharedInstances: findLayers(snapshot.layers, source, true).length,
      }, selectedIds, selectedStyles: { ...snapshot.selectedStyles, [data.instanceId]: data.computedStyles },
        ...(snapshot.contextMenu && !data.refresh && snapshot.contextMenu.instanceId !== data.instanceId ? { contextMenu: null } : {}),
        error: null, ...(data.refresh ? {} : { actionError: null }) });
      refreshMapping();
      const pendingMenu = !data.refresh && !data.isShift ? menuAfterSelect : undefined;
      if (pendingMenu) {
        menuAfterSelect = undefined;
        if (Date.now() <= pendingMenu.expires) update({ contextMenu: { ...pendingMenu.point, instanceId: data.instanceId } });
      }
    } else if (data.type === 'glide:clear-selection') {
      restoreIndex = undefined;
      menuAfterSelect = undefined;
      update({ selection: null, selectedIds: [], sourceReady: false, removableAutoLayout: false, contextMenu: null, actionError: null });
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
      if (typeof data.action === 'string' && canRunShortcut(data.action)) runShortcut(data.action);
    } else if (data.type === 'glide:contextmenu' && !snapshot.interacting && !snapshot.insertTool
        && typeof data.source === 'string' && Number.isFinite(data.clientX) && Number.isFinite(data.clientY)) {
      const rect = frame?.getBoundingClientRect();
      const width = frame?.offsetWidth;
      if (!rect || !width) return;
      const scale = rect.width / width;
      const source = liveSource(data.source);
      const candidates = findLayers(snapshot.layers, source, true);
      const selected = candidates.find(layer => snapshot.selectedIds.includes(layer.instanceId))
        ?? (candidates.length === 1 ? layerPath(snapshot.layers, candidates[0].instanceId)?.reverse().find(
          layer => snapshot.selectedIds.includes(layer.instanceId)) : undefined);
      if (selected || candidates.length === 1) {
        openContextMenu({ x: rect.left + data.clientX * scale, y: rect.top + data.clientY * scale }, selected ?? candidates[0]);
      }
    } else if (data.type === 'glide:element-hover-exit') update({ hovered: null });
    else if (data.type === 'glide:preview-scrolling' && snapshot.previewScrolling !== !!data.active) {
      update({ previewScrolling: !!data.active });
    }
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

  async function styleRules(instanceId: string, signal?: AbortSignal) {
    const { rules, stylesheets } = await readInspector('preview', { type: 'glide:inspector-rules', instanceId }, signal);
    return {
      rules: Array.isArray(rules) ? rules.slice(0, 60) : [],
      stylesheets: Array.isArray(stylesheets) ? stylesheets.slice(0, 60).filter(file => typeof file === 'string' && file.length <= 2048) : [],
    };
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

  async function readCssRule(rule: InspectorRule, signal?: AbortSignal): Promise<CssDestination> {
    const revision = snapshot.styleRulesRevision;
    const { styles } = await readInspector('server', { type: 'inspect-css-rule', ...rule }, signal);
    if (!styles || (signal && revision !== snapshot.styleRulesRevision)) {
      throw new Error('Glide could not read the current CSS rule.');
    }
    digests.set(canonical(styles.file), styles.digest);
    if (!styles.readOnly || typeof document === 'undefined') return { rule, source: styles };
    const readOnly = { ...styles.readOnly };
    for (const [property, reason] of Object.entries(styles.readOnly)) {
      for (const longhand of declarationProperties(property, 'var(--glide-source-value)')) {
        readOnly[longhand] ??= reason;
      }
    }
    return { rule, source: { ...styles, readOnly } };
  }

  async function readAuthoredCssRules(rules: InspectorRule[], sources: StyleSources | undefined, width: number, signal?: AbortSignal) {
    const entries = await Promise.all(authoredCssRules(rules, sources, width).map(async ({ rule, disabled }) => {
      if (disabled) return { rule, reason: disabled };
      try {
        return { rule, destination: await readCssRule(rule, signal) };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (isGeneratedRuleError(reason)) return;
        return { rule, reason };
      }
    }));
    return entries.filter(entry => entry !== undefined);
  }

  async function readStyleSources(target: Selection, signal?: AbortSignal) {
    const { file, line, column, expectedDigest } = selectedEdit(target);
    const revision = snapshot.styleRulesRevision;
    const owners = target.owners?.map(owner => {
      const ref = sourceRef(owner.source);
      return { name: owner.name, props: owner.props, ...ref, expectedDigest: ref && digests.get(ref.file) || undefined };
    });
    const { sources } = await readInspector('server', { type: 'inspect-style-sources', file, line, column, expectedDigest,
      ...(owners?.length && { owners }) }, signal);
    const current = selectedEdit(target);
    if (!sources || (sources.editScopes && (revision !== snapshot.styleRulesRevision
          || JSON.stringify(target.owners) !== JSON.stringify(snapshot.selection?.owners)))
        || sources.digest !== expectedDigest || current.expectedDigest !== expectedDigest
        || current.file !== file || current.line !== line || current.column !== column) {
      throw new Error('Glide could not read the current style sources.');
    }
    if (sources.editScopes) scopeRevisions.set(sources, revision);
    return sources;
  }

  function tailwindTarget(target: Selection, sources?: StyleSources, choice?: string) {
    const ref = selectedEdit(target);
    if (!sources?.editScopes) return { ref };
    if (scopeRevisions.get(sources) !== snapshot.styleRulesRevision
        || JSON.stringify(target.owners) !== JSON.stringify(snapshot.selection?.owners)) {
      throw new Error('The component scopes changed. Wait for Properties to refresh.');
    }
    const options = tailwindScopeOptions(sources);
    const scope = options.find(option => option.value === (choice ?? defaultTailwindScope(options)));
    if (!scope || scope.reason) throw new Error(scope?.reason ?? 'Choose an available component scope.');
    if (scope.usage) {
      const { file, line, column, expectedDigest } = scope.usage;
      const current = digests.get(canonical(file));
      if (!expectedDigest || (current && current !== expectedDigest)) {
        throw new Error('The component usage changed. Wait for Properties to refresh.');
      }
      return { ref: { file, line, column, expectedDigest } };
    }
    const variant = scope.variant && { group: scope.variant.group, option: scope.variant.option };
    return { ref, variant };
  }

  function stagedTailwindValues(target: Selection, breakpoint?: string, state?: StyleState, sources?: StyleSources, choice?: string) {
    if (!snapshot.hasDraft) return {};
    try {
      const { ref, variant } = tailwindTarget(target, sources, choice);
      return staged.tailwindValues(ref, breakpoint, state, variant);
    } catch {
      return {};
    }
  }

  function stagedStylexValues(target: Selection, destination: { source: { variable: string; key: string };
    condition: { pseudo?: string; media?: string } }) {
    const ref = sourceRef(target.source);
    return ref ? staged.stylexValues(ref, destination.source, destination.condition) : {};
  }

  async function writeDestinationStyles(target: Selection, context: DestinationContext, styles: Partial<Record<StyleProperty, string>>) {
    const properties = Object.keys(styles);
    if (!properties.length) return;
    if (context.sources && selectedEdit(target).expectedDigest !== context.sources.digest) {
      throw new Error('The style sources changed. Wait for Properties to refresh.');
    }
    const destination = resolveStyleDestination(context, properties[0]);
    if (snapshot.stagedMode && target.sharedInstances !== 1 && (destination?.kind !== 'tailwind' || !context.sources?.editScopes)) {
      throw new Error('Use Instant to edit layers that share this source.');
    }
    for (const property of properties) {
      const reason = destinationReadOnly(destination, property, context.state);
      if (reason) throw new Error(reason);
      if (destination?.kind === 'inline' && importantCssRule(context, property)) {
        throw new Error(`An authored !important rule overrides inline ${camelToKebab(property)}.`);
      }
    }
    if (!destination) return;
    switch (destination.kind) {
      case 'inline': return writeStyles(target, styles);
      case 'css': return writeCssStyles(target, destination.destination, styles);
      case 'tailwind': {
        validateStyles(styles);
        const { ref, variant } = tailwindTarget(target, context.sources, context.tailwindScope);
        const change = { type: 'style', value: styles, authoringRepresentation: 'tailwind',
          breakpoint: destination.breakpoint, pseudoState: destination.state, variant } as const;
        if (!context.sources?.editScopes) return editProperties(target, change, () => {});
        const edit = { ...ref, change };
        if (snapshot.stagedMode) return staged.stageMany([{ edit }]);
        return submit({ type: 'edit', ...edit }, () => {});
      }
      case 'stylex':
        validateStyles(styles);
        return editProperties(target, { type: 'stylex', variable: destination.source.variable,
          key: destination.source.key, styles, condition: destination.condition }, () => {});
    }
  }

  function cssValues(destination: CssDestination) {
    const { source, rule } = destination;
    return { ...source.declarations, ...staged.cssValues(source.file, rule.selector, rule.media) };
  }

  function migrationSource(target: Selection) {
    if (!canEditCanvasSelection(snapshot, target) || snapshot.hasDraft || snapshot.insertTool) {
      throw new Error('Select one editable layer and finish any pending edits before moving styles.');
    }
    return selectedEdit(target);
  }

  async function previewInlineMigration(target: Selection, inline: InspectorSource, destination: InlineMigrationDestination, keys: string[]) {
    const ref = migrationSource(target);
    if (ref.expectedDigest !== inline.digest) throw new Error('The layer changed. Reopen Move inline styles.');
    const className = destination.kind === 'new' && !destination.selector
      ? `glide-layer-${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}` : undefined;
    const maxDeclarations = MAX_STAGED_OPERATIONS - (className ? 2 : 1);
    const chosen = new Set(keys);
    if (!chosen.size || chosen.size > maxDeclarations
      || keys.some(key => !Object.hasOwn(inline.declarations, key))) {
      throw new Error(`Choose 1–${maxDeclarations} current inline declarations.`);
    }
    let selector: string;
    let source: InspectorSource | undefined;
    if (destination.kind === 'existing') {
      if (destination.rule.media !== null) throw new Error('Choose a base CSS rule.');
      selector = destination.rule.selector;
      ({ source } = await readCssRule(destination.rule));
    } else {
      selector = destination.selector ?? `.${className}`;
      if (!className && !inline.staticClasses?.includes(selector.slice(1))) {
        throw new Error('Choose a class that is statically authored on this layer.');
      }
      ({ styles: source } = await readInspector('server', { type: 'inspect-stylesheet', file: destination.file }));
      if (!source) throw new Error('Glide could not read this stylesheet.');
    }
    const rendered = inlineDeclarations(target.inlineStyle);
    const declarations = Object.entries(inline.declarations).map(([key, raw]) => {
      const property = camelToKebab(key);
      const browserValue = rendered?.getPropertyValue(property) ?? '';
      // JSX numeric lengths may acquire px when React renders the style.
      const value = CSS.supports(property, raw) ? raw
        : /^-?[\d.]+$/.test(raw) && /^-?[\d.]+px$/.test(browserValue) && Number(raw) === parseFloat(browserValue)
          ? browserValue : '';
      return { key, property, value, affected: declarationProperties(property, value) };
    });
    const remaining = new Set(declarations.filter(item => !chosen.has(item.key)).flatMap(item => item.affected));
    const { file, digest, declarations: baseDeclarations, important: priorities } = source;
    const important = new Set((priorities ?? []).flatMap(property => declarationProperties(property, baseDeclarations[property])));
    const edits: StagedEdit[] = declarations.filter(item => chosen.has(item.key)).map(({ property, value, affected }, index) => {
      if (!/^(?:-[a-z]+-)?[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(property) || !value || property === 'all'
        || /\b(?:url|(?:-webkit-)?image-set)\s*\(/i.test(value)) {
        throw new Error(`${property} cannot be moved safely. Deselect it to move the other styles.`);
      }
      if (remaining.has('all') || affected.some(name => remaining.has(name))) {
        throw new Error(`Select any overlapping inline declarations together with ${property}.`);
      }
      if (important.has('all') || affected.some(name => important.has(name))) {
        throw new Error(`An important declaration in the base rule overrides ${property}.`);
      }
      return {
        file, expectedDigest: digest, line: 1, column: 1,
        change: { type: 'css-rule', value: {
          selector, media: null, property, value, moveToEnd: true,
          ...(destination.kind === 'new' && index === 0 && { createBase: true }),
        } },
      };
    });
    migrationSource(target);
    if (className) edits.push({ ...ref, change: { type: 'append-class', value: className } });
    edits.push({ ...ref, change: { type: 'remove-style', value: [...chosen], removeEmptyAttribute: true } });
    const preview = await previewBatch(edits);
    if (!preview.success) throw new Error(preview.error.replace(/^[A-Z_]+: /, ''));
    return { edits, files: preview.files };
  }

  async function applyInlineMigration(target: Selection, edits: StagedEdit[]) {
    migrationSource(target);
    await submit({ type: 'batch-edit', edits }, () => {});
  }

  async function writeCssStyles(target: Selection, destination: CssDestination, styles: Partial<Record<StyleProperty, string>>) {
    selectedEdit(target);
    validateStyles(styles);
    const { rule: { selector, media }, source } = destination;
    for (const property of Object.keys(styles)) {
      const reason = source.readOnly?.[camelToKebab(property)] ?? source.readOnly?.[property];
      if (reason) throw new Error(reason);
    }
    const inline = inlineDeclarations(target.inlineStyle);
    const blocked = Object.keys(styles).map(camelToKebab).filter(property => inlineOverrides(inline, property, source.important));
    if (blocked.length) {
      throw new Error(`Inline styles override ${blocked.join(', ')}. Edit them in This layer (inline), or use Move inline styles to make them responsive.`);
    }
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

  /** Switch the selected element to another HTML tag; the writer checks what it holds and where it sits. */
  async function writeTag(target: Selection, tag: string) {
    if (!canInsert(snapshot) || snapshot.insertTool || restoringStructure()) {
      throw new Error('Finish the current edit before changing the tag.');
    }
    const ref = sourceRef(target.source);
    if (!ref || !/\.[jt]sx?$/.test(ref.file) || snapshot.selectedIds.length !== 1
      || findLayers(snapshot.layers, target.source, true).length !== 1) {
      throw new Error('Select a JSX element with its own editable source.');
    }
    const anchor = target.source;
    try {
      await mutate(target, { type: 'retag', tag }, remaps => {
        selectAfterRender = { source: mapping.remap(anchor, remaps), parent: false };
      });
    } catch (error) {
      throw new Error((error instanceof Error ? error.message : 'Glide could not change the tag.').replace(/^[A-Z_]+: /, ''));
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
    if (snapshot.insertTool) setInsertTool(null);
    layerSelection = undefined;
    update({ actionError: null });
    try {
      await submit({ type: action }, (_remaps, files) => {
        if (!files.length) return;
        for (const file of files) {
          restoredFiles.add(canonical(file.path));
          // Hot reload may keep the page's stamps when the restore moved no element; the tree reply checks that.
          requested.delete(canonical(file.path));
          requestSource(canonical(file.path));
        }
        // The restored snapshots do not have selection remaps. Discard old source positions.
        remapsWaitingForRender = [];
        restoreIndex = undefined;
        selectAfterRender = undefined;
        restoreStructure = undefined;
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

  function openContextMenu(point: Point, layer?: Layer) {
    if (snapshot.interacting || snapshot.insertTool) return;
    if (layer && !snapshot.selectedIds.includes(layer.instanceId)) {
      sendToPreview({ type: 'glide:select-element-by-id', id: layer.id, instanceId: layer.instanceId });
    }
    update({ contextMenu: { ...point, instanceId: layer?.instanceId } });
  }

  /** Select what lies under a preview point first; the menu opens once that selection arrives. */
  function openContextMenuAt(point: Point, previewPoint: Point) {
    if (snapshot.interacting || snapshot.insertTool) return;
    menuAfterSelect = { point, expires: Date.now() + 1500 };
    update({ contextMenu: null });
    sendToPreview({ type: 'glide:workbench-select-point', ...previewPoint, isShift: false });
  }

  function closeContextMenu() {
    if (snapshot.contextMenu) update({ contextMenu: null });
  }

  function setInsertTool(tool: InsertTool | null) {
    if (tool && !canInsert(snapshot)) return;
    if (tool !== snapshot.insertTool || !tool) insertGesture = undefined;
    update({ insertTool: tool, contextMenu: null });
  }

  function structureTargets(action: StructureAction) {
    const { selection, selectedIds, layers, contextMenu } = snapshot;
    if (!canInsert(snapshot) || !snapshot.sourceReady || !selection || snapshot.insertTool || restoringStructure()
        || (contextMenu?.instanceId && !selectedIds.includes(contextMenu.instanceId))) return;
    if (action === 'group' ? selectedIds.length < 2 : selectedIds.length !== 1) return;
    const paths = selectedIds.map(id => layerPath(layers, id));
    const path = paths.find(path => path?.at(-1)?.instanceId === selection.instanceId);
    if (!path) return;
    const layer = path.at(-1)!;
    const parent = path.at(-2);
    const ref = sourceRef(selection.source);
    if (!ref || !/\.[jt]sx?$/.test(ref.file)) return;
    const sources = paths.flatMap(path => path ? [liveSource(path.at(-1)!.id)] : []);
    if (sources.length !== selectedIds.length || sources.some(source =>
      sourceRef(source)?.file !== ref.file || findLayers(layers, source, true).length !== 1)) return;

    if (action === 'group') {
      if (!parent || paths.some(path => path?.at(-2) !== parent)) return;
      const indices = selectedIds.map(id => parent.children.findIndex(child => child.instanceId === id));
      if (Math.max(...indices) - Math.min(...indices) + 1 !== indices.length) return;
    }
    if (action === 'ungroup' && (layer.name !== 'div' || layer.autoLayout || layer.className || !layer.children.length)) return;
    if (action === 'paste') {
      // Paste lands inside the selection, so use the same container rule as reparenting in Layers.
      const copied = clipboard && sourceRef(clipboard)?.file === ref.file
        ? findLayers(layers, clipboard, true).find(layer => liveSource(layer.id) === clipboard) : undefined;
      if (!copied || !canReparentLayer(copied.name, layer.name)) return;
    }
    return { selection, layer, parent, sources };
  }

  function restoringStructure() {
    return !!restoreStructure && Date.now() <= restoreStructure.expires;
  }

  function selectStructureResult(pick: StructureResult) {
    restoreIndex = undefined;
    selectAfterRender = undefined;
    // Applied runs before the held renders of the edited file, so the snapshot is still the old tree.
    restoreStructure = { pick, before: layerShape(snapshot.layers), expires: Date.now() + 5000 };
    layerSelection = undefined;
    update({ selection: null, selectedIds: [], sourceReady: false, removableAutoLayout: false, hovered: null });
    sendToPreview({ type: 'glide:clear-selection' });
  }

  // The writer remaps every surviving JSX node. A new sibling or child has no surviving coordinate.
  function newStructureLayer(nodes: Layer[], source: string, remaps: SelectionRemap[]) {
    const file = sourceRef(source)?.file;
    const survived = new Set(remaps.filter(remap => sourceRef(remap.oldSourceId)?.file === file)
      .map(({ newCoordinates }) => `${newCoordinates.line}:${newCoordinates.column}`));
    return nodes.find(layer => {
      const ref = sourceRef(layer.id);
      return ref && ref.file === file && !survived.has(`${ref.line}:${ref.column}`);
    });
  }

  async function runStructureAction(action: StructureAction) {
    const targets = structureTargets(action);
    if (!targets) return;
    const { selection, layer, parent, sources } = targets;
    const source = selection.source;
    const siblings = parent?.children ?? snapshot.layers;
    const index = siblings.indexOf(layer);
    const fallback = (action === 'ungroup' ? layer.children : [])
      .concat(siblings.slice(index + 1), siblings.slice(0, index).reverse(), parent ? [parent] : []);
    const fallbackSources = fallback.map(layer => liveSource(layer.id));
    if (action === 'copy') clipboard = source;
    update({ actionError: null, contextMenu: null });
    if (action === 'copy') return;
    const change = action === 'group' ? { type: action, sources }
      : { type: action, source: action === 'paste' ? clipboard : source };
    try {
      await mutate(selection, change, remaps => {
        const anchor = mapping.remap(source, remaps);
        selectStructureResult(layers => {
          const selected = findLayers(layers, anchor)[0];
          if (action === 'paste') return newStructureLayer(selected?.children ?? [], anchor, remaps) ?? selected;
          const path = selected && layerPath(layers, selected.instanceId);
          if (action === 'group') return path?.at(-2);
          if (action === 'duplicate') {
            const siblings = path?.at(-2)?.children ?? layers;
            return newStructureLayer(siblings.slice(selected ? siblings.indexOf(selected) + 1 : 0), anchor, remaps) ?? selected;
          }
          for (const fallbackSource of fallbackSources) {
            const layer = findLayers(layers, mapping.remap(fallbackSource, remaps))[0];
            if (layer) return layer;
          }
        });
      });
    } catch (error) {
      structureError(error);
    }
  }

  function structureError(error: unknown) {
    reportActionError((error instanceof Error ? error.message : 'Glide could not change the layer structure.').replace(/^[A-Z_]+: /, ''));
  }

  function containerAt(point: Point) {
    return new Promise<ContainerHit | undefined>(resolve => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => finish(), 3000);
      function finish(hit?: ContainerHit) {
        clearTimeout(timer);
        containerQueries.delete(id);
        resolve(hit);
      }
      containerQueries.set(id, finish);
      sendToPreview({ type: 'glide:query', id, query: 'container-at', payload: point });
    });
  }

  async function insertOnCanvas(tool: InsertTool, start: Point, end: Point, draw: boolean, absolute: boolean) {
    if (!canInsert(snapshot) || snapshot.insertTool !== tool || insertGesture) return;
    const gesture = {};
    insertGesture = gesture;
    const { previewPath } = snapshot;
    // The preview may re-render while the bridge answers; the container is looked up again by its source.
    const isCurrent = () => insertGesture === gesture && canInsert(snapshot) && snapshot.previewPath === previewPath;
    reportActionError(null);
    try {
      // Drawing right after an insert or an Undo waits for the preview to render it instead of failing.
      const settle = Date.now() + 5000;
      while (isCurrent() && (restoringStructure() || restoredFiles.size) && Date.now() < settle) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (!isCurrent()) return;
      let hit = await containerAt(start);
      if (!hit && isCurrent()) {
        // The iframe can reload between the gesture and the hit test, while the edit controls stay mounted.
        await new Promise(resolve => setTimeout(resolve, 250));
        if (isCurrent()) hit = await containerAt(start);
      }
      if (!isCurrent()) return;
      const source = hit && liveSource(hit.parentId);
      const ref = source && sourceRef(source);
      if (!hit || !source || !ref || !/\.[jt]sx?$/.test(ref.file) || restoredFiles.has(ref.file)) {
        throw new Error('Choose an authored JSX container to insert a layer.');
      }
      const ownSource = () => findLayers(snapshot.layers, source, true).length === 1;
      // During a Vite reload the editor briefly holds an empty tree while the new page already answers.
      const treeSettle = Date.now() + 2000;
      while (isCurrent() && !ownSource() && Date.now() < treeSettle) await new Promise(resolve => setTimeout(resolve, 50));
      if (!isCurrent()) return;
      if (!ownSource()) throw new Error('Choose a container with its own source.');
      const expectedDigest = await layerRevision(ref.file);
      if (!isCurrent()) return;
      if (!expectedDigest || expectedDigest !== digests.get(canonical(ref.file)) || !ownSource()) {
        throw new Error('The source changed. Try drawing again.');
      }
      const display = absolute ? undefined : hit.display;
      if (!absolute && !display) throw new Error('Glide could not read the container layout. Try drawing again.');
      const dx = draw ? end.x - start.x : 0;
      const dy = draw ? end.y - start.y : 0;
      const flow = display === 'flex' || display === 'inline-flex';
      const change = {
        type: 'insert', elementType: tool,
        ...(draw && { width: Math.max(1, Math.round(Math.abs(dx))), height: Math.max(1, Math.round(Math.abs(dy))) }),
        ...(!flow && { x: Math.round(hit.x + Math.min(0, dx)), y: Math.round(hit.y + Math.min(0, dy)) }),
        // The same point inside the container, used when the writer can make it the containing block.
        ...(!flow && hit.own && Number.isFinite(hit.own.x) && Number.isFinite(hit.own.y)
          && { parentX: Math.round(hit.own.x + Math.min(0, dx)), parentY: Math.round(hit.own.y + Math.min(0, dy)) }),
      };
      await submit({ type: 'edit', ...ref, expectedDigest, change }, remaps => {
        const anchor = mapping.remap(source, remaps);
        selectStructureResult(layers => {
          const container = findLayers(layers, anchor)[0];
          return newStructureLayer(container?.children ?? [], anchor, remaps) ?? container;
        });
      });
    } catch (error) {
      if (insertGesture === gesture) structureError(error);
    } finally {
      if (insertGesture === gesture) setInsertTool(null);
    }
  }

  function canRunShortcut(action: string): action is EditorShortcut {
    if (action === 'cancel-tool') return !!snapshot.insertTool || !!snapshot.contextMenu;
    if (!canInsert(snapshot)) return false;
    if (insertTools.includes(action as InsertTool)) return true;
    if (structureActions.includes(action as StructureAction)) return !!structureTargets(action as StructureAction);
    if (action === 'auto-layout') return snapshot.sourceReady;
    if (action === 'undo') return snapshot.canUndo;
    return action === 'redo' && snapshot.canRedo;
  }

  function runShortcut(action: EditorShortcut) {
    if (action === 'auto-layout') void addAutoLayout();
    else if (action === 'undo' || action === 'redo') void changeHistory(action);
    else if (action === 'cancel-tool') setInsertTool(null);
    else if (insertTools.includes(action as InsertTool)) setInsertTool(action as InsertTool);
    else void runStructureAction(action as StructureAction);
  }

  function onKeyDown(event: KeyboardEvent) {
    // A modal (annotation or staged review) owns the keyboard: Backspace must not delete the layer behind it.
    if (document.querySelector('dialog:modal')) return;
    const action = editorShortcut(event);
    if (!action || !canRunShortcut(action)) return;
    event.preventDefault();
    runShortcut(action);
  }

  return {
    previewUrl: preview.href,
    writeTag,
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
    openContextMenu,
    openContextMenuAt,
    closeContextMenu,
    setInsertTool,
    insertOnCanvas,
    canRunStructureAction: (action: StructureAction) => !!structureTargets(action),
    runStructureAction,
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
    styleRules, readStyleSources, readAuthoredCssRules, writeDestinationStyles, stagedStylexValues, stagedTailwindValues, readInlineStyles, inlineValues, readCssRule, cssValues, writeCssStyles, resetInlineStyle,
    previewInlineMigration, applyInlineMigration,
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
        containerQueries.forEach(complete => complete());
        setInsertTool(null);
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
        containerQueries.forEach(complete => complete());
        setInsertTool(null);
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
  };
}

export type EditorSession = ReturnType<typeof createEditorSession>;
