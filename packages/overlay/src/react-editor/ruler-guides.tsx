import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import './ruler-guides.css';

export type Guide = { id: number; axis: 'x' | 'y'; position: number };

type GuideDrag = {
  guide: Guide;
  handle: HTMLButtonElement;
  pointerId: number;
  moved: boolean;
  initial: number;
};

function rulerTicks(length: number, scale: number) {
  const target = 48 / scale;
  const power = 10 ** Math.floor(Math.log10(target));
  const major = ([1, 2, 5, 10].find(value => value * power >= target) ?? 10) * power;
  const step = major / 5;
  return Array.from({ length: Math.floor(length / step) + 1 }, (_, index) => ({
    position: index * step,
    label: index % 5 === 0 ? String(index * step) : undefined,
  }));
}

export function RulerGuides({ width, height, scale, guides, onChange }: {
  width: number;
  height: number;
  scale: number;
  guides: Guide[];
  onChange: (guides: Guide[]) => void;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const drag = useRef<GuideDrag | null>(null);
  const [draft, setDraft] = useState<Guide | null>(null);
  const [active, setActive] = useState<number | null>(null);

  const limit = (axis: Guide['axis']) => axis === 'x' ? width : height;
  const label = (axis: Guide['axis']) => axis === 'x' ? 'Vertical' : 'Horizontal';
  const nextId = () => Math.max(0, ...guides.map(guide => guide.id)) + 1;
  const constrain = (axis: Guide['axis'], value: number) => Math.round(Math.max(0, Math.min(limit(axis), value)));

  function position(axis: Guide['axis'], point: { clientX: number; clientY: number }) {
    const box = surface.current!.getBoundingClientRect();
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
    if (event.button !== 0 || !event.isPrimary || drag.current || !surface.current) return;
    event.preventDefault();
    const initial = position(axis, event);
    const guide = existing ?? { id: nextId(), axis, position: constrain(axis, initial) };
    event.currentTarget.focus();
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

  function rail(axis: Guide['axis']) {
    const guideAxis = axis === 'x' ? 'y' : 'x';
    const description = 'Draw ' + label(guideAxis).toLowerCase() + ' guide';
    const dimension = axis === 'x' ? width : height;
    const offset = axis === 'x' ? 'left' : 'top';
    return <button type="button" className="guide-rail" data-axis={axis} aria-label={description} title={description}
      onPointerDown={event => begin(event, guideAxis)} onPointerMove={move} onPointerUp={finish}
      onPointerCancel={clear} onLostPointerCapture={clear}
      onClick={event => {
        if (event.detail === 0) onChange([...guides, { id: nextId(), axis: guideAxis, position: constrain(guideAxis, limit(guideAxis) / 2) }]);
      }}>
      {rulerTicks(dimension, scale).map(tick => <span key={tick.position} className="ruler-tick"
        data-major={tick.label !== undefined} aria-hidden="true" style={{ [offset]: tick.position * scale }}>
        {tick.label && <span>{tick.label}</span>}
      </span>)}
    </button>;
  }

  return <div className="ruler-surface" ref={surface}>
    <span className="ruler-corner" aria-hidden="true" />
    {rail('x')}{rail('y')}
    {guides.filter(guide => guide.position <= limit(guide.axis)).map(guide => {
      const current = draft?.id === guide.id ? draft : guide;
      return <button key={guide.id} type="button" className="canvas-guide" data-axis={guide.axis}
        aria-label={label(guide.axis) + ' guide at ' + current.position + ' px'}
        style={{ [guide.axis === 'x' ? 'left' : 'top']: current.position * scale }}
        onPointerDown={event => begin(event, guide.axis, guide)} onPointerMove={move}
        onPointerUp={finish} onPointerCancel={clear} onLostPointerCapture={clear}
        onPointerEnter={() => setActive(guide.id)} onPointerLeave={() => setActive(null)}
        onFocus={() => setActive(guide.id)} onBlur={() => setActive(null)}
        onKeyDown={event => nudge(event, guide)}>
        {(active === guide.id || draft?.id === guide.id) && <span className="guide-position" aria-hidden="true">{current.position}</span>}
      </button>;
    })}
    {draft && !guides.some(guide => guide.id === draft.id) && <span className="canvas-guide guide-draft" data-axis={draft.axis}
      style={{ [draft.axis === 'x' ? 'left' : 'top']: draft.position * scale }} aria-hidden="true">
      <span className="guide-position">{draft.position}</span>
    </span>}
  </div>;
}
