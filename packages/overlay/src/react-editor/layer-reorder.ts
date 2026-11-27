import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { createSourceMapping, type SourceReference } from '../source-mapping.js';
import type { EditorSession, Layer, LayerDropPosition, LayerMove } from './session.js';

const { parse } = createSourceMapping();

export function sortableSiblings(layers: Layer[]): Map<string, string[]> {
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

  const groups = new Map<string, string[]>();
  function collect(nodes: Layer[]) {
    const files = new Map<string, string[]>();
    for (const node of nodes) {
      const ref = locations.get(node);
      if (ref && counts.get(key(ref)) === 1) {
        const peers = files.get(ref.file) ?? [];
        peers.push(node.instanceId);
        files.set(ref.file, peers);
      }
      collect(node.children);
    }
    for (const peers of files.values()) {
      if (peers.length > 1) for (const id of peers) groups.set(id, peers);
    }
  }

  index(layers);
  collect(layers);
  return groups;
}

type Drop = { id: string; position: LayerDropPosition };
type Gesture = {
  id: string;
  peers: string[];
  pointerId: number;
  handle: HTMLElement;
  startX: number;
  startY: number;
  x: number;
  y: number;
  move?: LayerMove;
  scrollFrame?: number;
};

export function useLayerReorder(editor: EditorSession, scroll: RefObject<HTMLDivElement | null>, enabled: boolean) {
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
    if (!row || !id || id === current.id || !current.peers.includes(id) || !scroll.current?.contains(row)) return null;
    const { top, height } = row.getBoundingClientRect();
    return { id, position: current.y < top + height / 2 ? 'before' : 'after' };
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
    start(event: PointerEvent<HTMLElement>, id: string, peers: string[]) {
      if (!enabled || !event.isPrimary || event.button !== 0 || gesture.current) return;
      event.preventDefault();
      const { pointerId, clientX: x, clientY: y, currentTarget: handle } = event;
      gesture.current = { id, peers, pointerId, handle, startX: x, startY: y, x, y };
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
