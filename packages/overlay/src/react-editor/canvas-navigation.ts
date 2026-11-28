import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { canvasGestureMessage, canvasNavigationKey, canvasSelectionBoundsRequest, trustedWindowMessage,
  type CanvasGesture, type CanvasNavigationKey, type CanvasRect } from '@srivarsank/core';

type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Anchor = { content: Point; screen: Point };
type PinchEvent = Event & { clientX: number; clientY: number; scale: number };

const typingTarget = 'input, textarea, select, [contenteditable], [role="combobox"], [role="textbox"]';

export const MIN_CANVAS_ZOOM = 0.1;
export const MAX_CANVAS_ZOOM = 4;

export function clampCanvasZoom(scale: number) {
  return Math.min(MAX_CANVAS_ZOOM, Math.max(MIN_CANVAS_ZOOM, scale));
}

export function canvasPointAt(screen: Point, origin: Point, scale: number): Point {
  return { x: (screen.x - origin.x) / scale, y: (screen.y - origin.y) / scale };
}

export function scrollForCanvasAnchor(scroll: Point, origin: Point, scale: number, anchor: Anchor): Point {
  return {
    x: scroll.x + origin.x + anchor.content.x * scale - anchor.screen.x,
    y: scroll.y + origin.y + anchor.content.y * scale - anchor.screen.y,
  };
}

export function zoomForSelection(selection: CanvasRect, scene: Size) {
  return clampCanvasZoom(Math.min((scene.width - 48) / selection.width, (scene.height - 132) / selection.height));
}

const rectOrigin = ({ left, top }: DOMRect): Point => ({ x: left, y: top });
const scrollPosition = (element: HTMLElement): Point => ({ x: element.scrollLeft, y: element.scrollTop });

function wheelPixels(delta: number, mode: number, pageSize: number) {
  return delta * (mode === 1 ? 16 : mode === 2 ? pageSize : 1);
}

type Options = {
  scene: RefObject<HTMLDivElement | null>;
  artboard: RefObject<HTMLDivElement | null>;
  frame: RefObject<HTMLIFrameElement | null>;
  sceneSize: Size | null;
  fitScale: number;
  previewUrl: string;
  interacting: boolean;
  /** An insert tool is armed: it replaces the Hand tool, but Space still pans. */
  placing?: boolean;
  selection: CanvasRect | null | undefined;
  multiple: boolean;
  select: () => void;
};

export function useCanvasNavigation({ scene, artboard, frame, sceneSize, fitScale, previewUrl,
  interacting, placing = false, selection, multiple, select }: Options) {
  const [view, setView] = useState<{ zoom: number | null; anchor?: Anchor }>({ zoom: null });
  const [handOn, setHand] = useState(false);
  const [wasPlacing, setWasPlacing] = useState(placing);
  if (placing !== wasPlacing) {
    setWasPlacing(placing);
    if (placing) setHand(false);
  }
  const hand = handOn && !placing;
  const [space, setSpace] = useState(false);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ id: number; start: Point; scroll: Point } | null>(null);
  const selectionRequest = useRef(false);
  const scale = view.zoom ?? fitScale;
  const canPan = !interacting && (hand || space || dragging);

  useLayoutEffect(() => {
    const area = scene.current;
    const board = artboard.current;
    if (!area || !board || !sceneSize) return;
    if (view.zoom === null) {
      area.scrollTo(sceneSize.width, sceneSize.height);
    } else if (view.anchor) {
      const next = scrollForCanvasAnchor(scrollPosition(area), rectOrigin(board.getBoundingClientRect()), scale, view.anchor);
      area.scrollTo(next.x, next.y);
    }
  }, [scene, artboard, sceneSize, scale, view]);

  function center(area: HTMLDivElement, bottomInset = 0): Point {
    const bounds = area.getBoundingClientRect();
    return { x: bounds.left + area.clientWidth / 2, y: bounds.top + (area.clientHeight - bottomInset) / 2 };
  }

  function zoomAt(value: number, point?: Point) {
    const area = scene.current;
    const board = artboard.current;
    const zoom = clampCanvasZoom(value);
    if (!area || !board || zoom === view.zoom) return;
    const screen = point ?? center(area);
    setView({ zoom, anchor: { screen, content: canvasPointAt(screen, rectOrigin(board.getBoundingClientRect()), scale) } });
  }

  function fit() {
    selectionRequest.current = false;
    setView({ zoom: null });
  }

  function zoomSelection(rect: CanvasRect | null | undefined) {
    const area = scene.current;
    if (!area || !rect || rect.width <= 0 || rect.height <= 0) return;
    setView({
      zoom: zoomForSelection(rect, { width: area.clientWidth, height: area.clientHeight }),
      anchor: {
        content: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
        screen: center(area, 48),
      },
    });
  }

  function selectTool() {
    setHand(false);
    select();
  }

  function handTool() {
    setHand(true);
    select();
  }

  function stepZoom(direction: number) {
    zoomAt(scale + direction * 0.1);
  }

  const handleKey = useEffectEvent((action: CanvasNavigationKey) => {
    if (action === 'release') {
      setSpace(false);
      return;
    }
    if (interacting && action !== 'select') return;
    selectionRequest.current = false;
    switch (action) {
      case 'actual': zoomAt(1); break;
      case 'fit': fit(); break;
      case 'selection':
        if (multiple && frame.current?.contentWindow) {
          selectionRequest.current = true;
          frame.current.contentWindow.postMessage({ type: canvasSelectionBoundsRequest }, new URL(previewUrl).origin);
        } else {
          zoomSelection(selection);
        }
        break;
      case 'in': stepZoom(1); break;
      case 'out': stepZoom(-1); break;
      case 'select': selectTool(); break;
      case 'hand': handTool(); break;
      case 'grab': setSpace(true); break;
    }
  });

  const zoomGesture = useEffectEvent((factor: number, point: Point) => {
    if (interacting || drag.current) return;
    selectionRequest.current = false;
    // Commit geometry and its scroll correction before measuring the next gesture event.
    flushSync(() => zoomAt(scale * factor, point));
  });

  const zoomWheel = useEffectEvent((dy: number, mode: number, point: Point) => {
    const area = scene.current;
    if (!area) return;
    const y = wheelPixels(dy, mode, area.clientHeight);
    zoomGesture(Math.exp(-y * 0.002), point);
  });

  const receiveGesture = useEffectEvent((event: MessageEvent) => {
    if (interacting || event.data?.type !== canvasGestureMessage
      || !trustedWindowMessage(event, frame.current?.contentWindow, previewUrl)) return;
    const data: CanvasGesture = event.data;
    switch (data.kind) {
      case 'wheel':
      case 'pinch': {
        const bounds = frame.current?.getBoundingClientRect();
        if (!bounds || ![data.x, data.y].every(Number.isFinite)) return;
        const point = { x: bounds.left + data.x * scale, y: bounds.top + data.y * scale };
        if (data.kind === 'pinch') {
          if (Number.isFinite(data.factor) && data.factor > 0) zoomGesture(data.factor, point);
        } else if ([data.dy, data.mode].every(Number.isFinite)) {
          zoomWheel(data.dy, data.mode, point);
        }
        break;
      }
      case 'key':
        handleKey(data.action);
        break;
      case 'selection':
        if (!selectionRequest.current) return;
        selectionRequest.current = false;
        if (data.rect && [data.rect.x, data.rect.y, data.rect.width, data.rect.height].every(Number.isFinite)) {
          zoomSelection(data.rect);
        }
        break;
    }
  });

  const acceptKey = useEffectEvent((action: CanvasNavigationKey) => !interacting || action === 'select');
  useEffect(() => {
    const area = scene.current;
    if (!area) return;
    const surface = area.parentElement ?? area;
    function acceptsZoom(event: Event) {
      return !event.defaultPrevented && acceptKey('in') && !document.activeElement?.closest(typingTarget);
    }
    function wheel(event: WheelEvent) {
      if (!(event.ctrlKey || event.metaKey) || !acceptsZoom(event)) return;
      event.preventDefault();
      const mode = event.deltaMode;
      zoomWheel(event.deltaY, mode, { x: event.clientX, y: event.clientY });
    }
    let pinchScale = 1;
    function startPinch(event: Event) {
      if (!acceptsZoom(event)) return;
      event.preventDefault();
      pinchScale = 1;
    }
    function changePinch(event: Event) {
      const { clientX, clientY, scale } = event as PinchEvent;
      if (!acceptsZoom(event) || ![clientX, clientY, scale].every(Number.isFinite) || scale <= 0) return;
      event.preventDefault();
      zoomGesture(scale / pinchScale, { x: clientX, y: clientY });
      pinchScale = scale;
    }
    function keydown(event: KeyboardEvent) {
      const action = canvasNavigationKey(event);
      if (!action || !acceptKey(action)) return;
      event.preventDefault();
      if (!event.repeat) handleKey(action);
    }
    function keyup(event: KeyboardEvent) {
      if (event.code === 'Space' || event.key === ' ') handleKey('release');
    }
    function blur() {
      handleKey('release');
    }
    surface.addEventListener('wheel', wheel, { passive: false });
    surface.addEventListener('gesturestart', startPinch, { passive: false });
    surface.addEventListener('gesturechange', changePinch, { passive: false });
    window.addEventListener('keydown', keydown);
    window.addEventListener('keyup', keyup);
    window.addEventListener('blur', blur);
    window.addEventListener('message', receiveGesture);
    return () => {
      surface.removeEventListener('wheel', wheel);
      surface.removeEventListener('gesturestart', startPinch);
      surface.removeEventListener('gesturechange', changePinch);
      window.removeEventListener('keydown', keydown);
      window.removeEventListener('keyup', keyup);
      window.removeEventListener('blur', blur);
      window.removeEventListener('message', receiveGesture);
    };
  }, [scene]);

  function startPan(event: PointerEvent<HTMLDivElement>) {
    if (!canPan || !event.isPrimary || event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.stopPropagation();
    const area = event.currentTarget;
    drag.current = { id: event.pointerId, start: { x: event.clientX, y: event.clientY }, scroll: scrollPosition(area) };
    area.setPointerCapture(event.pointerId);
    setDragging(true);
  }

  function movePan(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    event.currentTarget.scrollTo(current.scroll.x + current.start.x - event.clientX,
      current.scroll.y + current.start.y - event.clientY);
  }

  function endPan(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
  }

  return { scale, hand, canPan, dragging, handTool, selectTool, stepZoom, fit, startPan, movePan, endPan };
}
