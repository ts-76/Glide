import { useCallback, useEffect, useRef, type KeyboardEvent, type PointerEvent } from 'react';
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

type Handle = typeof handles[number];
type Styles = Partial<Record<StyleProperty, string>>;

interface Drag {
  target: Selection;
  direction: Handle;
  handle: HTMLButtonElement;
  pointerId: number;
  x: number;
  y: number;
  scale: number;
  frame?: number;
  preview?: Styles;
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

export function CanvasEditing({ editor, snapshot, scale }: {
  editor: EditorSession;
  snapshot: ReturnType<EditorSession['getSnapshot']>;
  scale: number;
}) {
  const { selection } = snapshot;
  const current = useRef<Drag | null>(null);
  const canEdit = canEditCanvasSelection(snapshot, selection);

  const reset = useCallback(() => {
    const resize = current.current;
    if (!resize) return;
    current.current = null;
    if (resize.frame !== undefined) cancelAnimationFrame(resize.frame);
    if (resize.handle.hasPointerCapture(resize.pointerId)) resize.handle.releasePointerCapture(resize.pointerId);
    if (resize.previewed) editor.setCanvasStylePreview(resize.target);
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

  function begin(event: PointerEvent<HTMLButtonElement>, direction: Handle) {
    if (current.current || !canEdit || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    current.current = {
      target: selection,
      direction,
      handle: event.currentTarget,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      scale,
    };
  }

  function editAt(drag: Drag, event: PointerEvent<HTMLButtonElement>, draft = false) {
    return resizeStyles(drag.target, drag.direction,
      (event.clientX - drag.x) / drag.scale, (event.clientY - drag.y) / drag.scale, draft);
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const resize = current.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    if (!resize.preview && !Object.keys(editAt(resize, event)).length) return;
    resize.preview = editAt(resize, event, true);
    resize.frame ??= requestAnimationFrame(() => {
      resize.frame = undefined;
      if (!resize.preview) return;
      resize.previewed = true;
      editor.setCanvasStylePreview(resize.target, resize.preview);
    });
  }

  function finish(event: PointerEvent<HTMLButtonElement>) {
    const resize = current.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    const styles = editAt(resize, event);
    reset();
    void save(resize.target, styles);
  }

  function nudge(event: KeyboardEvent<HTMLButtonElement>, direction: Handle) {
    if (current.current || !canEdit || !Object.hasOwn(arrowOffsets, event.key)) return;
    const offset = arrowOffsets[event.key as keyof typeof arrowOffsets];
    const step = event.shiftKey ? 10 : 1;
    const delta = { x: offset.x * step, y: offset.y * step };
    const styles = resizeStyles(selection, direction, delta.x, delta.y);
    if (!Object.keys(styles).length) return;
    event.preventDefault();
    void save(selection, styles);
  }

  const rect = selection?.rect;
  if (!rect || rect.width <= 0 || rect.height <= 0 || !snapshot.sourceReady || snapshot.interacting
      || snapshot.selectedIds.length !== 1 || selection.sharedInstances !== 1) return null;

  const gestureHandlers = (direction: Handle) => ({
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => begin(event, direction),
    onPointerMove: move,
    onPointerUp: finish,
    onPointerCancel: reset,
    onLostPointerCapture: reset,
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => nudge(event, direction),
  });

  return (
    <div className="glide-canvas-resize" style={{
      left: rect.x * scale, top: rect.y * scale, width: rect.width * scale, height: rect.height * scale,
    }}>
      {handles.map(direction => <button
        key={direction.side}
        className="glide-canvas-resize-handle"
        type="button"
        data-resize-side={direction.side}
        aria-label={`Resize from the ${direction.side} edge`}
        disabled={!canEdit}
        {...gestureHandlers(direction)}
      />)}
    </div>
  );
}
