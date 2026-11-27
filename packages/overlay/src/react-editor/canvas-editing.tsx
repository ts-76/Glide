import { useCallback, useEffect, useEffectEvent, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { WorkbenchDrag } from '@srivarsank/core';
import { moveLayer, parseTranslate, type CanvasGuide, type Point } from './canvas-move.js';
import { canEditCanvasSelection, type EditorSession, type Selection, type StyleProperty } from './session.js';
import { sizeStyles } from './sizing.js';
import './canvas-editing.css';

const handles = [
  { side: 'top-left', x: -1, y: -1 },
  { side: 'top', x: 0, y: -1 },
  { side: 'top-right', x: 1, y: -1 },
  { side: 'right', x: 1, y: 0 },
  { side: 'bottom-right', x: 1, y: 1 },
  { side: 'bottom', x: 0, y: 1 },
  { side: 'bottom-left', x: -1, y: 1 },
  { side: 'left', x: -1, y: 0 },
];
const noGuides: readonly CanvasGuide[] = [];

type Handle = typeof handles[number];
type Styles = Partial<Record<StyleProperty, string>>;
type Gesture = { direction: Handle } | { rect: NonNullable<Selection['rect']>; translate: Point };

type DragPoint = Pick<WorkbenchDrag, 'pointerId' | 'clientX' | 'clientY' | 'altKey'>;

interface Drag {
  target: Selection;
  gesture: Gesture;
  handle?: HTMLButtonElement;
  pointerId: number;
  x: number;
  y: number;
  scale: number;
  frame?: number;
  preview?: { styles: Styles; alignment: Partial<Point> };
  previewed?: boolean;
}

function resizeStyles(target: Selection, direction: Handle, x: number, y: number, draft = false): Styles {
  const styles: Styles = {};
  const deltas = { width: x * direction.x, height: y * direction.y };
  for (const axis of ['width', 'height'] as const) {
    const delta = deltas[axis];
    if ((!draft && Math.abs(delta) < 0.5) || (axis === 'width' ? !direction.x : !direction.y)) continue;
    const computed = target.styles[axis];
    const start = computed?.endsWith('px') ? parseFloat(computed) : target.size[axis];
    const size = Math.max(1, Math.round(start + delta));
    if (!draft && size === Math.round(start)) continue;
    Object.assign(styles, sizeStyles(target.sizing, axis, 'fixed', size + 'px', target.styles.display));
  }
  return styles;
}

const arrowOffsets = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
} as const;

export function CanvasEditing({ editor, snapshot, scale, viewportHeight, guides = noGuides }: {
  editor: EditorSession;
  snapshot: ReturnType<EditorSession['getSnapshot']>;
  scale: number;
  viewportHeight: number;
  guides?: readonly CanvasGuide[];
}) {
  const { selection } = snapshot;
  const current = useRef<Drag | null>(null);
  const [alignment, setAlignment] = useState<Partial<Point>>({});
  const canEdit = canEditCanvasSelection(snapshot, selection);
  const rect = selection?.rect;
  const hasHandles = snapshot.sourceReady && selection?.sharedInstances === 1;
  const translate = parseTranslate(selection?.styles.translate);
  const movement = hasHandles && rect && rect.width > 0 && rect.height > 0
    && translate && CSS.supports('translate', '1px 1px') ? { rect, translate } : null;
  const dragTarget = canEdit && movement ? selection.instanceId : null;

  useEffect(() => {
    editor.setCanvasDragTarget(dragTarget, scale);
    return () => editor.setCanvasDragTarget(null, 0);
  }, [editor, dragTarget, scale]);


  const reset = useCallback(() => {
    const resize = current.current;
    if (!resize) return;
    current.current = null;
    if (resize.frame !== undefined) cancelAnimationFrame(resize.frame);
    if (resize.handle?.hasPointerCapture(resize.pointerId)) resize.handle.releasePointerCapture(resize.pointerId);
    if (!resize.handle) editor.cancelCanvasDrag(resize.pointerId);
    if (resize.previewed) editor.setCanvasStylePreview(resize.target);
    setAlignment(previous => previous.x === undefined && previous.y === undefined ? previous : {});
  }, [editor]);

  useEffect(() => {
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape' || !current.current) return;
      event.preventDefault();
      reset();
    }
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('keydown', escape, true);
      reset();
    };
  }, [reset]);

  useEffect(() => {
    const resize = current.current;
    if (resize && (!canEdit || resize.scale !== scale || resize.target.instanceId !== selection.instanceId
        || resize.target.source !== selection.source)) reset();
  }, [canEdit, reset, scale, selection]);

  async function save(target: Selection, styles: Styles) {
    if (!Object.keys(styles).length || !canEditCanvasSelection(editor.getSnapshot(), target)) return;
    editor.reportActionError(null);
    try {
      await editor.writeStyles(target, styles);
    } catch (error) {
      editor.reportActionError((error instanceof Error ? error.message : 'Glide could not update the layer.').replace(/^[A-Z_]+: /, ''));
    }
  }

  function begin(event: PointerEvent<HTMLButtonElement>, gesture: Gesture) {
    if (current.current || !canEdit || !event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    current.current = {
      target: selection,
      gesture,
      handle: event.currentTarget,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      scale,
    };
  }

  function editAt(drag: Drag, event: DragPoint, draft = false): {
    styles: Styles; alignment: Partial<Point>;
  } {
    const inputScale = drag.handle ? drag.scale : 1;
    const x = (event.clientX - drag.x) / inputScale;
    const y = (event.clientY - drag.y) / inputScale;
    if ('direction' in drag.gesture) {
      return { styles: resizeStyles(drag.target, drag.gesture.direction, x, y, draft), alignment: {} };
    }
    if (!drag.preview && Math.hypot(x, y) * drag.scale < 4) return { styles: {}, alignment: {} };
    if (!x && !y && !draft) return { styles: {}, alignment: {} };
    const { rect, translate: origin } = drag.gesture;
    const movement = moveLayer(rect, origin, { x, y }, (event.altKey || (!x && !y)) ? noGuides : guides, 6 / drag.scale);
    return { styles: movement.changed || draft ? { translate: movement.translate } : {}, alignment: movement.alignment };
  }

  function move(event: DragPoint) {
    const resize = current.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    if (!resize.preview && !Object.keys(editAt(resize, event).styles).length) return;
    resize.preview = editAt(resize, event, true);
    resize.frame ??= requestAnimationFrame(() => {
      resize.frame = undefined;
      if (!resize.preview) return;
      resize.previewed = true;
      editor.setCanvasStylePreview(resize.target, resize.preview.styles);
      const next = resize.preview.alignment;
      setAlignment(previous => previous.x === next.x && previous.y === next.y ? previous : next);
    });
  }

  function finish(event: DragPoint) {
    const resize = current.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    const { styles } = editAt(resize, event);
    reset();
    void save(resize.target, styles);
  }

  const receiveCanvasDrag = useEffectEvent((event: WorkbenchDrag) => {
    const active = current.current;
    if (event.phase === 'start') {
      if (active || !canEdit || !movement || selection.instanceId !== event.instanceId) return;
      current.current = {
        target: selection, gesture: movement, pointerId: event.pointerId,
        x: event.clientX, y: event.clientY, scale,
      };
    } else if (active && !active.handle && active.pointerId === event.pointerId && active.target.instanceId === event.instanceId) {
      if (event.phase === 'move') move(event);
      else if (event.phase === 'end') finish(event);
      else reset();
    }
  });

  useEffect(() => editor.subscribeCanvasDrag(receiveCanvasDrag), [editor]);

  function nudge(event: KeyboardEvent<HTMLButtonElement>, gesture: Gesture) {
    if (current.current || !canEdit || !Object.hasOwn(arrowOffsets, event.key)) return;
    const offset = arrowOffsets[event.key as keyof typeof arrowOffsets];
    const step = event.shiftKey ? 10 : 1;
    const delta = { x: offset.x * step, y: offset.y * step };
    const styles = 'direction' in gesture ? resizeStyles(selection, gesture.direction, delta.x, delta.y)
      : { translate: moveLayer(gesture.rect, gesture.translate, delta, noGuides, 0).translate };
    if (!Object.keys(styles).length) return;
    event.preventDefault();
    void save(selection, styles);
  }

  if (!rect || rect.width <= 0 || rect.height <= 0 || snapshot.interacting || snapshot.selectedIds.length !== 1) return null;
  const above = rect.y * scale;
  const below = (viewportHeight - rect.y - rect.height) * scale;
  const dimensionsPlacement = below >= 32 ? 'below' : above >= 52 ? 'above' : 'inside';
  const dimensions = `${Math.round(rect.width)} × ${Math.round(rect.height)}`;
  const gestureHandlers = (gesture: Gesture) => ({
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => begin(event, gesture),
    onPointerMove: move,
    onPointerUp: finish,
    onPointerCancel: reset,
    onLostPointerCapture: reset,
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => nudge(event, gesture),
  });

  return <>
    {alignment.x !== undefined && <div className="glide-canvas-snap-guide" data-axis="x" style={{ left: alignment.x * scale }} />}
    {alignment.y !== undefined && <div className="glide-canvas-snap-guide" data-axis="y" style={{ top: alignment.y * scale }} />}
    <div className="glide-canvas-resize" style={{
      left: rect.x * scale, top: rect.y * scale, width: rect.width * scale, height: rect.height * scale,
    }}>
      <span className="canvas-selection-size" data-placement={dimensionsPlacement} aria-hidden="true">{dimensions}</span>
      {movement && <button type="button" className="glide-canvas-move-border" aria-label="Move layer"
        title="Drag to move layer" aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight" disabled={!canEdit} {...gestureHandlers(movement)} />}
      {hasHandles && handles.map(direction => <button
        key={direction.side}
        className="glide-canvas-resize-handle"
        type="button"
        data-resize-side={direction.side}
        aria-label={`Resize from the ${direction.side} edge`}
        disabled={!canEdit}
        {...gestureHandlers({ direction })}
      />)}
    </div>
  </>;
}
