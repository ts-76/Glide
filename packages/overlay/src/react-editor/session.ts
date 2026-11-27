import { trustedWindowMessage } from '@srivarsank/core';
import { createMutationTransport } from '../mutation-transport.js';
import { createSourceMapping, type SelectionRemap } from '../source-mapping.js';
import type { ReactEditorConfig } from '../react-editor-html.js';

export type StyleProperty = 'width' | 'height' | 'paddingTop' | 'paddingRight' | 'paddingBottom' | 'paddingLeft'
  | 'marginTop' | 'marginRight' | 'marginBottom' | 'marginLeft'
  | 'display' | 'flexDirection' | 'flexWrap' | 'justifyContent' | 'alignItems' | 'rowGap' | 'columnGap'
  | 'fontSize' | 'fontWeight' | 'lineHeight' | 'textAlign' | 'color' | 'backgroundColor' | 'borderRadius' | 'opacity';

export interface Layer {
  id: string;
  instanceId: string;
  name: string;
  text?: string;
  className?: string;
  children: Layer[];
}

export interface Selection {
  instanceId: string;
  source: string;
  styles: Partial<Record<StyleProperty, string>>;
  tag: string;
  text?: string;
  sharedInstances: number;
}

interface EditorSnapshot {
  connection: 'connecting' | 'ready' | 'disconnected';
  layers: Layer[];
  selection: Selection | null;
  hovered: string | null;
  previewReady: boolean;
  title: string;
  interacting: boolean;
  sourceReady: boolean;
  saving: boolean;
  error: string | null;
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
  const listeners = new Set<() => void>();
  let frame: HTMLIFrameElement | null = null;
  let socket: WebSocket | null = null;
  let remapsWaitingForRender: SelectionRemap[][] = [];
  let held: MessageEvent[] = [];
  let treeSignature = '';
  let restoreIndex: number | undefined;
  let pending: {
    id: string;
    target: Selection;
    property: StyleProperty;
    value: string;
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  let snapshot: EditorSnapshot = {
    connection: 'connecting', layers: [], selection: null, hovered: null,
    previewReady: false, title: 'Live preview', interacting: false,
    sourceReady: false, saving: false, error: null,
  };

  function update(change: Partial<EditorSnapshot>) {
    snapshot = { ...snapshot, ...change };
    listeners.forEach(listener => listener());
  }

  const send = (message: object) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };
  const sendToPreview = (message: object) => frame?.contentWindow?.postMessage(message, preview.origin);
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

  function refreshMapping() {
    const source = snapshot.selection && sourceRef(snapshot.selection.source);
    const digest = source && digests.get(source.file);
    if (snapshot.sourceReady !== !!digest) update({ sourceReady: !!digest });
    if (source && !digest) requestSource(source.file);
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
      refreshMapping();
    } else if (message.type === 'tree') {
      if (typeof message.requestedFile === 'string') requested.delete(message.requestedFile);
      if (typeof message.file === 'string' && typeof message.digest === 'string') {
        if (message.requestedFile) aliases.set(normalize(message.requestedFile), normalize(message.file));
        digests.set(canonical(message.file), message.digest);
        refreshMapping();
      } else if (snapshot.selection && sourceRef(snapshot.selection.source)?.file === message.requestedFile) {
        update({ sourceReady: false, error: message.error });
      }
    } else if (message.type === 'status' && pending && message.transactionId === pending.id) {
      if (message.success) {
        for (const file of message.changedFiles || []) digests.set(canonical(file.path), file.newDigest);
        const remaps = message.selectionRemaps || [];
        if (remaps.length) remapsWaitingForRender.push(remaps);
        const selection = snapshot.selection;
        if (selection) {
          // Keep the controls on the saved revision until the preview reports its next computed styles.
          update({ selection: {
            ...selection,
            source: mapping.remap(selection.source, remaps),
            styles: selection.instanceId === pending.target.instanceId
              ? { ...selection.styles, [pending.property]: pending.value } : selection.styles,
          } });
          refreshMapping();
        }
      }
      transport.accept(message);
      finish(message.success ? undefined : message.error || 'Glide could not save the change.');
    } else if (message.type === 'scene_update') {
      const source = snapshot.selection && sourceRef(snapshot.selection.source);
      if (source && !pending && typeof message.file === 'string' && canonical(message.file) === source.file) {
        digests.delete(source.file);
        refreshMapping();
      }
    }
  }

  function receivePreview(event: MessageEvent) {
    if (!trustedWindowMessage(event, frame?.contentWindow, preview.href)) return;
    const data = event.data;
    if (pending && (held.length || (data.type === 'glide:dom-tree' && data.rendered))
        && ['glide:ready', 'glide:dom-tree', 'glide:overlay', 'glide:clear-selection'].includes(data.type)) {
      held.push(event);
      return;
    }
    if (data.type === 'glide:ready') {
      const selected = snapshot.selection;
      // The bridge assigns new identities on a full iframe reload. Restore the same source occurrence.
      restoreIndex = selected ? Math.max(0, findLayers(snapshot.layers, selected.source, true)
        .findIndex(layer => layer.instanceId === selected.instanceId)) : undefined;
      update({
        previewReady: true, hovered: null, sourceReady: false,
        title: (typeof data.title === 'string' && data.title.trim().slice(0, 120)) || 'Live preview',
      });
      if (snapshot.interacting) sendToPreview({ type: 'glide:set-interaction-mode', enabled: true });
    } else if (data.type === 'glide:dom-tree' && Array.isArray(data.tree)) {
      if (data.rendered) remapsWaitingForRender = [];
      const signature = JSON.stringify(data.tree);
      if (signature !== treeSignature) {
        treeSignature = signature;
        update({ layers: data.tree });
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
      restoreIndex = undefined;
      const source = liveSource(data.source);
      update({ selection: {
        instanceId: data.instanceId, source, styles: data.computedStyles,
        tag: typeof data.computedStyles.tagName === 'string' ? data.computedStyles.tagName : 'Element',
        text: typeof data.textContent === 'string' ? data.textContent : undefined,
        sharedInstances: findLayers(snapshot.layers, source, true).length,
      }, error: null });
      refreshMapping();
    } else if (data.type === 'glide:clear-selection' || data.type === 'glide:element-deselected') {
      if (data.type === 'glide:clear-selection' || snapshot.selection?.instanceId === data.instanceId) {
        restoreIndex = undefined;
        update({ selection: null, sourceReady: false });
      }
    } else if (data.type === 'glide:element-hover-exit') update({ hovered: null });
  }

  return {
    previewUrl: preview.href,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => snapshot,
    setInteractionMode,
    attachFrame(element: HTMLIFrameElement | null) { frame = element; },
    start() {
      window.addEventListener('message', receivePreview);
      socket = new WebSocket(socketUrl);
      socket.onopen = () => send({ type: 'hello', token: config.token });
      socket.onmessage = receiveServer;
      socket.onclose = () => {
        transport.disconnected();
        update({ connection: 'disconnected' });
        finish('Glide disconnected before confirming the save. Reload the editor to check the current source.');
      };
      return () => {
        window.removeEventListener('message', receivePreview);
        if (socket) {
          socket.onclose = null;
          socket.close();
        }
        finish('The editor closed before the save was confirmed.');
      };
    },
    select(layer: Layer) {
      if (snapshot.interacting) setInteractionMode(false);
      sendToPreview({ type: 'glide:select-element-by-id', id: layer.id, instanceId: layer.instanceId, scrollIntoView: true });
    },
    hover(layer?: Layer) {
      if (snapshot.interacting) return;
      if (layer) sendToPreview({ type: 'glide:hover-element-by-id', id: layer.id, instanceId: layer.instanceId });
      else sendToPreview({ type: 'glide:hover-element-exit' });
    },
    write(target: Selection, property: StyleProperty, value: string) {
      return new Promise<void>((resolve, reject) => {
        const ref = snapshot.selection?.instanceId === target.instanceId && sourceRef(snapshot.selection.source);
        const digest = ref && digests.get(ref.file);
        if (!ref || !digest || !snapshot.sourceReady || snapshot.connection !== 'ready' || pending) {
          reject(new Error('The selected source is unavailable or another change is saving.'));
          return;
        }
        const cssProperty = property.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
        if (!CSS.supports(cssProperty, value)) {
          reject(new Error('Enter a valid CSS value.'));
          return;
        }
        const id = crypto.randomUUID();
        const timer = setTimeout(() => {
          finish('Glide did not confirm the save. Reload the editor to check the current source.');
          socket?.close();
        }, 12000);
        pending = { id, target, property, value, resolve, reject, timer };
        update({ saving: true });
        transport.send(JSON.stringify({
          type: 'edit', transactionId: id, ...ref, expectedDigest: digest,
          change: { type: 'style', value: { [property]: value }, authoringRepresentation: 'inline' },
        }));
      });
    },
  };
}

export type EditorSession = ReturnType<typeof createEditorSession>;
