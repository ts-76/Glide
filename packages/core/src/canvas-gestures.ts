import type { trustedWindowMessage } from './window-messages.js';

export const canvasGestureMessage = 'glide:canvas-gesture';
export const canvasSelectionBoundsRequest = 'glide:canvas-selection-bounds-request';

export type CanvasRect = { x: number; y: number; width: number; height: number };

export type CanvasGesture =
  | { kind: 'wheel'; x: number; y: number; dy: number; mode: number }
  | { kind: 'pinch'; x: number; y: number; factor: number }
  | { kind: 'key'; action: CanvasNavigationKey }
  | { kind: 'selection'; rect: CanvasRect | null };

export type CanvasNavigationKey = 'hand' | 'select' | 'grab' | 'release' | 'actual' | 'fit' | 'selection' | 'in' | 'out';

export function canvasNavigationKey(event: KeyboardEvent): CanvasNavigationKey | undefined {
  const target = event.target instanceof Element ? event.target : null;
  if (event.defaultPrevented || event.isComposing || event.altKey
    || target?.closest('input, textarea, select, [contenteditable], [role="combobox"], [role="textbox"], [aria-modal="true"]')) return;
  const key = event.key.toLowerCase();
  if (event.ctrlKey || event.metaKey) {
    if (key === '=' || key === '+') return 'in';
    if (key === '-') return 'out';
  } else if (event.shiftKey) {
    if (event.code === 'Digit0' || key === '0') return 'actual';
    if (event.code === 'Digit1' || key === '1') return 'fit';
    if (event.code === 'Digit2' || key === '2') return 'selection';
  } else {
    if (key === 'h') return 'hand';
    if (key === 'v') return 'select';
    if ((event.code === 'Space' || key === ' ') && !target?.closest(':is(button, [role="button"]):focus-visible')) return 'grab';
  }
}

type CanvasForwardingOptions = {
  enabled: () => boolean;
  editorUrl: () => string;
  selectedAttribute: string;
  navigationKey: typeof canvasNavigationKey;
  trustedMessage: typeof trustedWindowMessage;
};

/** Serialized into both preview bridges. Runtime dependencies must be passed in. */
export function installCanvasGestureForwarding(win: Window, options: CanvasForwardingOptions) {
  const doc = win.document;
  function editorOrigin() {
    try {
      const origin = new URL(options.editorUrl()).origin;
      return origin === 'null' ? undefined : origin;
    } catch {
      return undefined;
    }
  }

  function send(gesture: CanvasGesture, origin: string) {
    win.parent.postMessage({ type: 'glide:canvas-gesture', ...gesture }, origin);
  }

  function zoomOrigin(event: Event) {
    if (!options.enabled() || event.defaultPrevented || doc.activeElement?.closest(
      'input, textarea, select, [contenteditable], [role="combobox"], [role="textbox"]',
    )) return;
    return editorOrigin();
  }

  win.addEventListener('wheel', event => {
    if (!event.ctrlKey && !event.metaKey) return;
    const origin = zoomOrigin(event);
    if (!origin) return;
    event.preventDefault();
    const mode = event.deltaMode;
    send({ kind: 'wheel', x: event.clientX, y: event.clientY, dy: event.deltaY, mode }, origin);
  }, { passive: false });

  let pinchScale = 1;
  win.addEventListener('gesturestart', event => {
    if (!zoomOrigin(event)) return;
    event.preventDefault();
    pinchScale = 1;
  }, { passive: false });
  win.addEventListener('gesturechange', event => {
    const origin = zoomOrigin(event);
    const { clientX, clientY, scale } = event as Event & { clientX: number; clientY: number; scale: number };
    if (!origin || ![clientX, clientY, scale].every(Number.isFinite) || scale <= 0) return;
    event.preventDefault();
    send({ kind: 'pinch', x: clientX, y: clientY, factor: scale / pinchScale }, origin);
    pinchScale = scale;
  }, { passive: false });

  let spaceHeld = false;
  function releaseSpace() {
    if (!spaceHeld) return;
    spaceHeld = false;
    const origin = editorOrigin();
    if (origin) send({ kind: 'key', action: 'release' }, origin);
  }

  win.addEventListener('keydown', event => {
    if (!options.enabled()) return;
    const action = options.navigationKey(event);
    const origin = action && editorOrigin();
    if (!action || !origin) return;
    event.preventDefault();
    if (event.repeat) return;
    if (action === 'grab') spaceHeld = true;
    send({ kind: 'key', action }, origin);
  });
  win.addEventListener('keyup', event => {
    if (event.code === 'Space' || event.key === ' ') releaseSpace();
  });
  win.addEventListener('blur', releaseSpace);

  win.addEventListener('message', event => {
    if (!options.enabled() || event.data?.type !== 'glide:canvas-selection-bounds-request') return;
    const origin = editorOrigin();
    if (!origin || !options.trustedMessage(event, win.parent, origin)) return;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const element of Array.from(doc.querySelectorAll(`[${options.selectedAttribute}]`))) {
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      left = Math.min(left, rect.left);
      top = Math.min(top, rect.top);
      right = Math.max(right, rect.right);
      bottom = Math.max(bottom, rect.bottom);
    }
    send({ kind: 'selection', rect: left === Infinity
      ? null : { x: left, y: top, width: right - left, height: bottom - top } }, origin);
  });
}
