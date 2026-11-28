import { describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import { canvasGestureMessage, canvasNavigationKey, canvasSelectionBoundsRequest,
  installCanvasGestureForwarding, trustedWindowMessage } from '../../packages/core/src/index.js';
import { canvasPointAt, clampCanvasZoom, scrollForCanvasAnchor, zoomForSelection } from
  '../../packages/overlay/src/react-editor/canvas-navigation.js';

describe('canvas navigation geometry', () => {
  it('clamps zoom to 10% through 400%', () => {
    expect(clampCanvasZoom(0.01)).toBe(0.1);
    expect(clampCanvasZoom(0.75)).toBe(0.75);
    expect(clampCanvasZoom(8)).toBe(4);
  });

  it.each([0.1, 0.75, 1, 4])('preserves the cursor anchor after reflow at scale %s', scale => {
    const screen = { x: 370, y: 285 };
    const content = canvasPointAt(screen, { x: 140, y: 93 }, 0.8);
    const scroll = { x: 620, y: 380 };
    const reflowedOrigin = { x: 45, y: 120 };
    const next = scrollForCanvasAnchor(scroll, reflowedOrigin, scale, { screen, content });
    const origin = {
      x: reflowedOrigin.x - (next.x - scroll.x),
      y: reflowedOrigin.y - (next.y - scroll.y),
    };
    expect(origin.x + content.x * scale).toBeCloseTo(screen.x);
    expect(origin.y + content.y * scale).toBeCloseTo(screen.y);
  });

  it('fits selection bounds by the limiting axis within the zoom range', () => {
    const scene = { width: 848, height: 732 };
    expect(zoomForSelection({ x: 0, y: 0, width: 200, height: 300 }, scene)).toBe(2);
    expect(zoomForSelection({ x: 0, y: 0, width: 800, height: 100 }, scene)).toBe(1);
    expect(zoomForSelection({ x: 0, y: 0, width: 20, height: 20 }, scene)).toBe(4);
    expect(zoomForSelection({ x: 0, y: 0, width: 10000, height: 10000 }, scene)).toBe(0.1);
  });
});

describe('serialized preview gesture forwarding', () => {
  function setup() {
    const parent = { postMessage: vi.fn() };
    const rects = [
      { left: 40, top: 50, right: 90, bottom: 150, width: 50, height: 100 },
      { left: 20, top: 75, right: 50, bottom: 200, width: 30, height: 125 },
      { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
    ];
    const document = {
      activeElement: null,
      querySelectorAll: vi.fn(() => rects.map(rect => ({ getBoundingClientRect: () => rect }))),
    };
    const win = Object.assign(new EventTarget(), { parent, document });
    const state = { enabled: true, editorUrl: 'https://editor.test/workbench' };
    const install = runInNewContext(`(${installCanvasGestureForwarding.toString()})`, { URL });
    install(win, {
      enabled: () => state.enabled,
      editorUrl: () => state.editorUrl,
      selectedAttribute: 'data-test-selected',
      navigationKey: runInNewContext(`(${canvasNavigationKey.toString()})`, { Element: class {} }),
      trustedMessage: runInNewContext(`(${trustedWindowMessage.toString()})`, { URL }),
    });
    function dispatch(type: string, properties = {}) {
      const event = Object.assign(new Event(type, { cancelable: true }), properties);
      win.dispatchEvent(event);
      return event;
    }
    return { parent, document, state, dispatch };
  }

  it('leaves plain wheel scrolling to the preview', () => {
    const { dispatch, parent } = setup();
    expect(dispatch('wheel', { deltaY: 120 }).defaultPrevented).toBe(false);
    expect(parent.postMessage).not.toHaveBeenCalled();
  });

  it.each(['ctrlKey', 'metaKey'])('forwards %s wheel as cursor-anchored zoom', modifier => {
    const { dispatch, parent } = setup();
    expect(dispatch('wheel', {
      [modifier]: true, clientX: 35, clientY: 64, deltaY: -120, deltaMode: 1,
    }).defaultPrevented).toBe(true);
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: canvasGestureMessage, kind: 'wheel', x: 35, y: 64, dy: -120, mode: 1,
    }, 'https://editor.test');
  });

  it('leaves modified wheel alone when forwarding is disabled or the editor origin is unavailable', () => {
    const { dispatch, parent, state } = setup();
    state.enabled = false;
    expect(dispatch('wheel', { ctrlKey: true }).defaultPrevented).toBe(false);
    state.enabled = true;
    state.editorUrl = '';
    expect(dispatch('wheel', { metaKey: true }).defaultPrevented).toBe(false);
    expect(parent.postMessage).not.toHaveBeenCalled();
  });

  it('forwards incremental WebKit pinch zoom', () => {
    const { dispatch, parent } = setup();
    expect(dispatch('gesturestart').defaultPrevented).toBe(true);
    expect(dispatch('gesturechange', { clientX: 20, clientY: 30, scale: 2 }).defaultPrevented).toBe(true);
    dispatch('gesturechange', { clientX: 20, clientY: 30, scale: 3 });
    expect(parent.postMessage.mock.calls).toEqual([2, 1.5].map(factor => [{
      type: canvasGestureMessage, kind: 'pinch', x: 20, y: 30, factor,
    }, 'https://editor.test']));
  });

  it('forwards navigation keys and releases Space once after blur', () => {
    const { dispatch, parent } = setup();
    const space = { key: ' ', code: 'Space' };
    expect(dispatch('keydown', space).defaultPrevented).toBe(true);
    expect(dispatch('keydown', { ...space, repeat: true }).defaultPrevented).toBe(true);
    dispatch('blur');
    dispatch('keyup', space);
    for (const [key, code] of [[')', 'Digit0'], ['!', 'Digit1'], ['@', 'Digit2']]) {
      expect(dispatch('keydown', { key, code, shiftKey: true }).defaultPrevented).toBe(true);
    }
    expect(parent.postMessage.mock.calls).toEqual(['grab', 'release', 'actual', 'fit', 'selection'].map(action => [{
      type: canvasGestureMessage, kind: 'key', action,
    }, 'https://editor.test']));
  });

  it('answers selection bounds requests only from the editor window and origin', () => {
    const { dispatch, document, parent } = setup();
    const request = { source: parent, origin: 'https://editor.test', data: { type: canvasSelectionBoundsRequest } };
    dispatch('message', { ...request, source: {} });
    dispatch('message', { ...request, origin: 'https://other.test' });
    expect(parent.postMessage).not.toHaveBeenCalled();
    dispatch('message', request);
    expect(document.querySelectorAll).toHaveBeenCalledExactlyOnceWith('[data-test-selected]');
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: canvasGestureMessage, kind: 'selection', rect: { x: 20, y: 50, width: 70, height: 150 },
    }, 'https://editor.test');
  });
});
