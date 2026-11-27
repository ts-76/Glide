export type WorkbenchDrag = {
  type: 'glide:workbench-drag';
  phase: 'start' | 'move' | 'end' | 'cancel';
  instanceId: string;
  pointerId: number;
  clientX: number;
  clientY: number;
  altKey: boolean;
};

/** Serialized into both preview bridges. Coordinates are in preview CSS pixels. */
export function createWorkbenchDrag(win: Window) {
  let target: { node: Element; instanceId: string; scale: number } | null = null;
  let gesture: {
    handle: Element;
    instanceId: string;
    pointerId: number;
    x: number;
    y: number;
    started: boolean;
    select: () => void;
  } | null = null;
  let suppressClick = false;

  function send(current: NonNullable<typeof gesture>, phase: WorkbenchDrag['phase'], x: number, y: number, altKey: boolean) {
    win.parent.postMessage({
      type: 'glide:workbench-drag', phase, instanceId: current.instanceId,
      pointerId: current.pointerId, clientX: x, clientY: y, altKey,
    }, '*');
  }

  function release(current: NonNullable<typeof gesture>) {
    gesture = null;
    if (current.started) win.document.documentElement.removeAttribute('data-glide-workbench-dragging');
    if (current.handle.hasPointerCapture?.(current.pointerId)) current.handle.releasePointerCapture(current.pointerId);
  }

  function cancel(pointerId?: number) {
    const current = gesture;
    if (!current || (pointerId !== undefined && current.pointerId !== pointerId)) return false;
    if (current.started) send(current, 'cancel', current.x, current.y, false);
    suppressClick = true;
    release(current);
    return true;
  }

  function setTarget(node: Element | null, instanceId: string, scale: number) {
    if (node === target?.node && instanceId === target.instanceId && scale === target.scale) return;
    cancel();
    target?.node.removeAttribute('data-glide-workbench-draggable');
    target = node && Number.isFinite(scale) && scale > 0 ? { node, instanceId, scale } : null;
    target?.node.setAttribute('data-glide-workbench-draggable', '');
  }

  function begin(event: PointerEvent, hit: Element, select: () => void) {
    if (gesture || !target?.node.isConnected || !target.node.contains(hit) || !event.isPrimary || event.button !== 0
        || event.shiftKey || event.ctrlKey || event.metaKey) return false;
    // Capture the element the pointer actually hit so a short press still delivers its native click and double-click.
    const handle = event.target as Element;
    gesture = {
      handle, select, instanceId: target.instanceId, pointerId: event.pointerId,
      x: event.clientX, y: event.clientY, started: false,
    };
    handle.setPointerCapture(event.pointerId);
    return true;
  }

  function move(event: PointerEvent) {
    const current = gesture;
    if (!current || current.pointerId !== event.pointerId || !target) return false;
    if (!current.started) {
      if (Math.hypot(event.clientX - current.x, event.clientY - current.y) * target.scale < 4) return true;
      current.started = true;
      win.document.documentElement.setAttribute('data-glide-workbench-dragging', '');
      send(current, 'start', current.x, current.y, event.altKey);
    }
    send(current, 'move', event.clientX, event.clientY, event.altKey);
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  function end(event: PointerEvent) {
    const current = gesture;
    if (!current || current.pointerId !== event.pointerId) return false;
    release(current);
    if (current.started) {
      suppressClick = true;
      send(current, 'end', event.clientX, event.clientY, event.altKey);
      event.preventDefault();
      event.stopPropagation();
    } else current.select();
    return true;
  }

  return { setTarget, begin, move, end, cancel, clearClick() { suppressClick = false; }, consumeClick(event: MouseEvent) {
    if (!suppressClick || event.detail === 0) return false;
    suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  } };
}
