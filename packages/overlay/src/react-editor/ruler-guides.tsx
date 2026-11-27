import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import './ruler-guides.css';

export type Guide = { id: number; axis: 'x' | 'y'; position: number };

type GuideDrag = {
  guide: Guide;
  handle: HTMLButtonElement;
  pointerId: number;
  moved: boolean;
  initial: number;
};

type Point = { x: number; y: number };
type Extent = { width: number; height: number };
type RulerGeometry = { origin: Point; viewport: Extent };

function rulerTicks(length: number, origin: number, scale: number) {
  const target = 72 / scale;
  const power = 10 ** Math.floor(Math.log10(target));
  const major = ([1, 2, 5, 10].find(value => value * power >= target) ?? 10) * power;
  const step = major / 10;
  const spacing = step * scale;
  const first = Math.ceil(-origin / spacing);
  const last = Math.floor((length - origin) / spacing);
  return Array.from({ length: Math.max(0, last - first + 1) }, (_, offset) => {
    const index = first + offset;
    return {
      index,
      position: index * spacing + origin,
      kind: index % 10 === 0 ? 'major' : index % 5 === 0 ? 'middle' : 'minor',
      label: index % 10 === 0 ? String(index * step) : undefined,
    };
  });
}

export function RulerGuides({ scene, artboard, width, height, scale, selection, guides, onChange }: {
  scene: RefObject<HTMLDivElement | null>;
  artboard: RefObject<HTMLDivElement | null>;
  width: number;
  height: number;
  scale: number;
  selection?: (Point & Extent) | null;
  guides: Guide[];
  onChange: (guides: Guide[]) => void;
}) {
  const [geometry, setGeometry] = useState<RulerGeometry | null>(null);
  const drag = useRef<GuideDrag | null>(null);
  const [draft, setDraft] = useState<Guide | null>(null);
  const [active, setActive] = useState<number | null>(null);

  useLayoutEffect(() => {
    const scroll = scene.current;
    const frame = artboard.current;
    if (!scroll || !frame) return;
    let pending: number | undefined;
    function measure() {
      if (!scroll || !frame) return;
      const sceneBox = scroll.getBoundingClientRect();
      const frameBox = frame.getBoundingClientRect();
      const x = frameBox.left - sceneBox.left;
      const y = frameBox.top - sceneBox.top;
      const viewport = { width: scroll.clientWidth, height: scroll.clientHeight };
      setGeometry(current => current?.origin.x === x && current.origin.y === y &&
        current.viewport.width === viewport.width && current.viewport.height === viewport.height
        ? current : { origin: { x, y }, viewport });
    }
    function onScroll() {
      if (pending !== undefined) return;
      pending = requestAnimationFrame(() => { pending = undefined; measure(); });
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroll);
    observer.observe(frame);
    scroll.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      observer.disconnect();
      scroll.removeEventListener('scroll', onScroll);
      if (pending !== undefined) cancelAnimationFrame(pending);
    };
  }, [scene, artboard, width, height, scale]);

  const limit = (axis: Guide['axis']) => axis === 'x' ? width : height;
  const label = (axis: Guide['axis']) => axis === 'x' ? 'Vertical' : 'Horizontal';
  const nextId = () => Math.max(0, ...guides.map(guide => guide.id)) + 1;
  const constrain = (axis: Guide['axis'], value: number) => Math.round(Math.max(0, Math.min(limit(axis), value)));

  function position(axis: Guide['axis'], point: { clientX: number; clientY: number }) {
    const box = artboard.current!.getBoundingClientRect();
    return axis === 'x' ? (point.clientX - box.left) / scale : (point.clientY - box.top) / scale;
  }

  function clear() {
    const current = drag.current;
    drag.current = null;
    setDraft(null);
    if (current?.handle.hasPointerCapture(current.pointerId)) current.handle.releasePointerCapture(current.pointerId);
  }

  useEffect(() => {
    function cancel(event: globalThis.KeyboardEvent) {
      if (!drag.current || event.key !== 'Escape') return;
      event.preventDefault();
      clear();
    }
    window.addEventListener('keydown', cancel);
    return () => window.removeEventListener('keydown', cancel);
  }, []);

  function begin(event: PointerEvent<HTMLButtonElement>, axis: Guide['axis'], existing?: Guide) {
    if (event.button !== 0 || !event.isPrimary || drag.current || !artboard.current) return;
    event.preventDefault();
    const initial = position(axis, event);
    const guide = existing ?? { id: nextId(), axis, position: constrain(axis, initial) };
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { guide, pointerId: event.pointerId, handle: event.currentTarget, moved: false, initial };
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const { guide } = current;
    const value = position(guide.axis, event);
    current.moved ||= Math.abs(value - current.initial) * scale >= 3;
    if (current.moved) setDraft({ ...guide, position: constrain(guide.axis, value) });
  }

  function finish(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    clear();
    if (!current.moved) return;
    const { guide } = current;
    const value = position(guide.axis, event);
    const next = guides.filter(item => item.id !== guide.id);
    if (value >= 0 && value <= limit(guide.axis)) next.push({ ...guide, position: constrain(guide.axis, value) });
    onChange(next);
  }

  function nudge(event: KeyboardEvent<HTMLButtonElement>, guide: Guide) {
    const before = guide.axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
    const after = guide.axis === 'x' ? 'ArrowRight' : 'ArrowDown';
    const rest = guides.filter(item => item.id !== guide.id);
    if (event.key === 'Backspace' || event.key === 'Delete') {
      event.preventDefault();
      onChange(rest);
    } else if (event.key === before || event.key === after) {
      event.preventDefault();
      const delta = (event.key === before ? -1 : 1) * (event.shiftKey ? 10 : 1);
      onChange([...rest, { ...guide, position: constrain(guide.axis, guide.position + delta) }]);
    }
  }

  const visibleGuides = guides.filter(guide => guide.position <= limit(guide.axis));
  const displayedGuides = visibleGuides.map(guide => draft?.id === guide.id ? draft : guide);
  const newGuide = draft && !visibleGuides.some(guide => guide.id === draft.id) ? draft : null;
  const marks = newGuide ? [...displayedGuides, newGuide] : displayedGuides;

  function isVisible(guide: Guide) {
    if (!geometry) return false;
    const pixel = geometry.origin[guide.axis] + guide.position * scale;
    return pixel >= 0 && pixel <= (guide.axis === 'x' ? geometry.viewport.width : geometry.viewport.height);
  }

  function rail(axis: Guide['axis']) {
    const guideAxis = axis === 'x' ? 'y' : 'x';
    const description = 'Draw ' + label(guideAxis).toLowerCase() + ' guide';
    const dimension = axis === 'x' ? 'width' : 'height';
    const offset = axis === 'x' ? 'left' : 'top';
    const origin = geometry?.origin[axis] ?? 0;
    const length = geometry?.viewport[dimension] ?? 0;
    const selectionStart = selection ? origin + Math.max(0, selection[axis]) * scale : 0;
    const selectionEnd = selection ? origin + Math.min(limit(axis), selection[axis] + selection[dimension]) * scale : 0;
    return <button type="button" className="guide-rail" data-axis={axis} aria-label={description} title={description}
      onPointerDown={event => begin(event, guideAxis)} onPointerMove={move} onPointerUp={finish}
      onPointerCancel={clear} onLostPointerCapture={clear}
      onClick={event => {
        if (event.detail === 0) onChange([...guides, { id: nextId(), axis: guideAxis, position: constrain(guideAxis, limit(guideAxis) / 2) }]);
      }}>
      {selectionEnd > selectionStart && <span className="ruler-selection" aria-hidden="true"
        style={{ [offset]: selectionStart, [dimension]: selectionEnd - selectionStart }} />}
      {rulerTicks(length, origin, scale).map(tick => <span key={tick.index} className="ruler-tick"
        data-kind={tick.kind} data-zero={tick.label === '0' || undefined} aria-hidden="true"
        style={{ [offset]: Math.round(tick.position) }}>
        {tick.label && <span>{tick.label}</span>}
      </span>)}
      {marks.filter(guide => guide.axis === axis && isVisible(guide)).map(guide =>
        <span key={guide.id} className="ruler-guide-mark" aria-hidden="true"
          data-active={active === guide.id || draft?.id === guide.id || undefined}
          style={{ [offset]: Math.round(origin + guide.position * scale) }} />)}
    </button>;
  }

  function lineStyle(guide: Guide) {
    return { [guide.axis === 'x' ? 'left' : 'top']: Math.round((geometry?.origin[guide.axis] ?? 0) + guide.position * scale) };
  }

  return <div className="ruler-surface">
    <span className="ruler-corner" aria-hidden="true" />
    {rail('x')}{rail('y')}
    <div className="ruler-guide-lines">
      {visibleGuides.filter(guide => isVisible(guide) || draft?.id === guide.id).map(guide => {
        const current = draft?.id === guide.id ? draft : guide;
        const isActive = active === guide.id || draft?.id === guide.id;
        return <button key={guide.id} type="button" className="canvas-guide" data-axis={guide.axis} data-active={isActive || undefined}
          aria-label={label(guide.axis) + ' guide at ' + current.position + ' px'}
          style={lineStyle(current)}
          onPointerDown={event => begin(event, guide.axis, guide)} onPointerMove={move}
          onPointerUp={finish} onPointerCancel={clear} onLostPointerCapture={clear}
          onPointerEnter={() => setActive(guide.id)} onPointerLeave={() => setActive(null)}
          onFocus={() => setActive(guide.id)} onBlur={() => setActive(null)}
          onKeyDown={event => nudge(event, guide)}>
          {isActive && <span className="guide-position" aria-hidden="true">{current.position}</span>}
        </button>;
      })}
      {newGuide && <span className="canvas-guide guide-draft" data-axis={newGuide.axis} data-active
        style={lineStyle(newGuide)} aria-hidden="true">
        <span className="guide-position">{newGuide.position}</span>
      </span>}
    </div>
  </div>;
}
