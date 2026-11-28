import type { CanvasLanding } from '@srivarsank/core';
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { createSourceMapping, type SourceReference } from '../source-mapping.js';
import type { EditorSession } from './session.js';
import type { Layer, LayerDropPosition, LayerMove } from './editor-model.js';

const { parse } = createSourceMapping();

// Use containers with an unambiguous child model for visual reparenting.
const flowContainers = new Set(['article', 'aside', 'blockquote', 'dd', 'details', 'dialog', 'div',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'header', 'li', 'main', 'nav', 'section', 'td', 'th']);
const requiredParents = new Map([
  ['li', ['ul', 'ol', 'menu']],
  ['dd', ['dl']],
  ['dt', ['dl']],
  ['tr', ['thead', 'tbody', 'tfoot']],
  ['td', ['tr']],
  ['th', ['tr']],
  ['caption', ['table']],
  ['colgroup', ['table']],
  ['col', ['colgroup']],
  ['thead', ['table']],
  ['tbody', ['table']],
  ['tfoot', ['table']],
  ['option', ['select', 'optgroup', 'datalist']],
  ['optgroup', ['select']],
  ['legend', ['fieldset']],
  ['summary', ['details']],
  ['head', []],
  ['body', []],
  ['html', []],
]);

export function canReparentLayer(sourceTag: string, destinationTag: string) {
  if (sourceTag === 'form' && destinationTag === 'form') return false;
  const parents = requiredParents.get(sourceTag);
  return parents ? parents.includes(destinationTag) : flowContainers.has(destinationTag);
}

interface LayerMoveTarget {
  file: string;
  tag: string;
  parent: string | null;
  ancestors: string[];
  peers: string[];
}

export function layerMoveTargets(layers: Layer[]): Map<string, LayerMoveTarget> {
  const locations = new Map<Layer, SourceReference>();
  const counts = new Map<string, number>();
  const key = (ref: SourceReference) => `${ref.file}:${ref.line}:${ref.column}`;

  function index(nodes: Layer[]) {
    for (const node of nodes) {
      const ref = parse(node.id);
      if (ref) {
        locations.set(node, ref);
        const location = key(ref);
        counts.set(location, (counts.get(location) ?? 0) + 1);
      }
      index(node.children);
    }
  }

  const targets = new Map<string, LayerMoveTarget>();
  function collect(nodes: Layer[], ancestors: string[]) {
    const files = new Map<string, string[]>();
    const parent = ancestors.at(-1) ?? null;
    for (const node of nodes) {
      const ref = locations.get(node);
      if (ref && counts.get(key(ref)) === 1) {
        const peers = files.get(ref.file) ?? [];
        peers.push(node.instanceId);
        files.set(ref.file, peers);
        targets.set(node.instanceId, { file: ref.file, tag: node.name, parent, ancestors, peers });
      }
      if (node.children.length) collect(node.children, [...ancestors, node.instanceId]);
    }
  }

  index(layers);
  collect(layers, []);
  return targets;
}

type Drop = { id: string; position: LayerDropPosition };

export function findLayerDrop(targets: ReturnType<typeof layerMoveTargets>, from: string, id: string, offset: number): Drop | null {
  const source = targets.get(from);
  const anchor = targets.get(id);
  if (!source || !anchor || from === id || source.file !== anchor.file || anchor.ancestors.includes(from)) return null;

  if (offset >= 0.25 && offset < 0.75 && canReparentLayer(source.tag, anchor.tag)) {
    return { id, position: 'inside' };
  }

  const parent = anchor.parent ? targets.get(anchor.parent) : undefined;
  const reorder = source.parent === anchor.parent;
  const reparent = parent?.file === source.file && canReparentLayer(source.tag, parent.tag);
  if (!reorder && !reparent) return null;
  return { id, position: offset < 0.5 ? 'before' : 'after' };
}

export function chooseCanvasLanding(targets: ReturnType<typeof layerMoveTargets>, from: string,
  candidates: CanvasLanding[]): CanvasLanding | null {
  const source = targets.get(from);
  if (!source?.parent) return null;
  let firstFrame: CanvasLanding | null = null;
  let flexInsertion: CanvasLanding | null = null;
  for (const candidate of candidates) {
    const container = targets.get(candidate.id);
    if (!container || container.file !== source.file || candidate.id === from || container.ancestors.includes(from)
        || (source.parent !== candidate.id && !canReparentLayer(source.tag, container.tag))) continue;
    const insertion = candidate.insertion;
    const anchor = insertion && targets.get(insertion.id);
    const adjacent = insertion && insertion.position !== 'inside' && insertion.id !== from
      && anchor?.parent === candidate.id && anchor.file === source.file;
    if (candidate.layout === 'block' && source.parent === candidate.id && adjacent) return candidate;
    if (candidate.layout === 'flex' && (adjacent || (insertion?.position === 'inside' && insertion.id === candidate.id))) {
      flexInsertion ??= candidate;
    }
    if (!firstFrame || (firstFrame.layout !== 'flex' && candidate.layout === 'flex')) {
      firstFrame = { ...candidate, insertion: undefined };
    }
  }
  return flexInsertion ?? firstFrame;
}

type Gesture = {
  id: string;
  pointerId: number;
  handle: HTMLElement;
  startX: number;
  startY: number;
  x: number;
  y: number;
  move?: LayerMove;
  scrollFrame?: number;
};

export function useLayerReorder(editor: EditorSession, scroll: RefObject<HTMLDivElement | null>, enabled: boolean,
  targets: ReturnType<typeof layerMoveTargets>) {
  const gesture = useRef<Gesture | null>(null);
  const [dragged, setDragged] = useState<string | null>(null);
  const [drop, setDrop] = useState<Drop | null>(null);

  const clear = useCallback(() => {
    const current = gesture.current;
    if (!current) return;
    gesture.current = null;
    if (current.scrollFrame) cancelAnimationFrame(current.scrollFrame);
    if (current.handle.hasPointerCapture(current.pointerId)) current.handle.releasePointerCapture(current.pointerId);
    setDragged(null);
    setDrop(null);
  }, []);

  useEffect(() => {
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape' || !gesture.current) return;
      event.preventDefault();
      clear();
    }
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('keydown', escape);
      clear();
    };
  }, [clear]);

  useEffect(() => {
    if (!enabled) clear();
  }, [clear, enabled]);

  function hit(current: Gesture): Drop | null {
    const row = document.elementFromPoint(current.x, current.y)?.closest<HTMLElement>('[data-layer-id]');
    const id = row?.dataset.layerId;
    if (!row || !id || !scroll.current?.contains(row)) return null;
    const { top, height } = row.getBoundingClientRect();
    return findLayerDrop(targets, current.id, id, (current.y - top) / height);
  }

  function mark(current: Gesture) {
    const target = hit(current);
    setDrop(previous => previous?.id === target?.id && previous?.position === target?.position ? previous : target);
  }

  function scrollAtEdge() {
    const current = gesture.current;
    const panel = scroll.current;
    if (!current?.move || !panel) return;
    const { top, bottom, left, right } = panel.getBoundingClientRect();
    if (current.x >= left && current.x <= right && current.y >= top && current.y <= bottom) {
      const up = Math.max(0, top + 32 - current.y);
      const down = Math.max(0, current.y - bottom + 32);
      if (up || down) {
        const before = panel.scrollTop;
        panel.scrollTop += Math.round((down - up) * 0.4);
        if (panel.scrollTop !== before) mark(current);
      }
    }
    current.scrollFrame = requestAnimationFrame(scrollAtEdge);
  }

  return {
    dragged, drop,
    start(event: PointerEvent<HTMLElement>, id: string) {
      if (!enabled || !targets.has(id) || !event.isPrimary || event.button !== 0 || gesture.current) return;
      event.preventDefault();
      const { pointerId, clientX: x, clientY: y, currentTarget: handle } = event;
      gesture.current = { id, pointerId, handle, startX: x, startY: y, x, y };
      handle.setPointerCapture(pointerId);
    },
    move(event: PointerEvent<HTMLElement>) {
      const current = gesture.current;
      if (!current || current.pointerId !== event.pointerId) return;
      current.x = event.clientX;
      current.y = event.clientY;
      if (!current.move) {
        if (Math.hypot(current.x - current.startX, current.y - current.startY) < 4) return;
        const move = editor.prepareLayerMove(current.id);
        if (!move) { clear(); return; }
        current.move = move;
        setDragged(current.id);
        editor.hover();
        current.scrollFrame = requestAnimationFrame(scrollAtEdge);
      }
      mark(current);
    },
    end(event: PointerEvent<HTMLElement>) {
      const current = gesture.current;
      if (!current || current.pointerId !== event.pointerId) return;
      current.x = event.clientX;
      current.y = event.clientY;
      const target = current.move && hit(current);
      clear();
      if (current.move && target) void editor.reorderLayer(current.move, target.id, target.position);
    },
    cancel(event: PointerEvent<HTMLElement>) {
      if (gesture.current?.pointerId === event.pointerId) clear();
    },
    keyboard(event: KeyboardEvent<HTMLButtonElement>, id: string, peers: string[]) {
      if (!enabled || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
          || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
      event.preventDefault();
      const up = event.key === 'ArrowUp';
      const adjacent = peers[peers.indexOf(id) + (up ? -1 : 1)];
      const move = adjacent && editor.prepareLayerMove(id);
      if (move) void editor.reorderLayer(move, adjacent, up ? 'before' : 'after');
    },
  };
}
