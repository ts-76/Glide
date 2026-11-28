import { expect, test } from 'vitest';
import vm from 'node:vm';
import { createFrameQueries } from '../../packages/core/src/frame-queries.js';
import { buildBridgeScript } from '../../packages/vite-plugin/src/index.js';

const attributes = { source: 'data-gl-source', selected: 'data-glide-selected', hover: 'data-glide-hover' };

function element(localName: string, source: string | null, parentElement: any = null, position = 'static') {
  const attrs: Record<string, string> = source ? { 'data-gl-source': source } : {};
  return { localName, tagName: localName.toUpperCase(), parentElement, position, clientLeft: 0, clientTop: 0, scrollLeft: 0, scrollTop: 0,
    hasAttribute: (name: string) => name in attrs, getAttribute: (name: string) => attrs[name] ?? null,
    querySelectorAll: (): any[] => [], contains: (_el: any) => false,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 50 }) };
}

function page() {
  const main = element('main', 'App.tsx:3:5', null, 'relative');
  const span = element('span', 'App.tsx:4:7', main);
  const win = { scrollX: 0, scrollY: 0,
    getComputedStyle: (el: any) => ({ position: el.position, display: 'block', transform: 'none', backgroundColor: 'rgb(1, 2, 3)' }),
    document: { elementFromPoint: () => span, querySelectorAll: () => [main, span, element('main', 'App.tsx:3:5')] } };
  return win;
}

test('a point resolves to the nearest authored container and an offset in its containing block', () => {
  const run = createFrameQueries(page(), attributes);
  expect(run('container-at', { x: 40, y: 60 })).toEqual({ parentId: 'App.tsx:3:5', x: 30, y: 40, display: 'block' });
  expect(run('first-container', {})).toEqual({ parentId: 'App.tsx:3:5' });
  expect(run('sources', {})).toEqual(['App.tsx:3:5', 'App.tsx:4:7', 'App.tsx:3:5']);
  expect(run('unknown', {})).toBeNull();
});

test('the function is self-contained, so it runs in the editor page and in the bridge', () => {
  const source = createFrameQueries.toString();
  const run = vm.runInNewContext(`(${source})`)(page(), attributes);
  expect(run('first-container', {})).toEqual({ parentId: 'App.tsx:3:5' });
  expect(buildBridgeScript('data-gl-source', 'data-glide-hover', 'data-glide-selected', 4)).toMatch(/case ["']container-at["']/);
});

test('the bridge answers a query from the editor with the same id', () => {
  const sent: any[] = [];
  const listeners: Record<string, ((event: any) => void)[]> = {};
  const parent = { postMessage: (message: any) => sent.push(message) };
  const main = element('main', 'App.tsx:3:5');
  const node = () => ({ style: {}, setAttribute() {}, appendChild() {}, addEventListener() {}, classList: { add() {}, remove() {} } });
  const document: any = { referrer: 'http://127.0.0.1:5173/__glide/', readyState: 'complete', documentElement: node(), head: node(), body: node(),
    createElement: node, addEventListener() {}, querySelectorAll: () => [main], querySelector: () => null, elementFromPoint: () => main };
  const window: any = { parent, top: {}, document, location: { ancestorOrigins: ['http://127.0.0.1:5173'], href: 'http://localhost:5173/' },
    addEventListener: (type: string, listener: (event: any) => void) => { (listeners[type] ||= []).push(listener); },
    getComputedStyle: () => ({ position: 'static', transform: 'none' }), requestAnimationFrame: () => 0, setTimeout: () => 0, setInterval: () => 0,
    MutationObserver: class { observe() {} }, ResizeObserver: class { observe() {} } };
  window.window = window;
  vm.runInNewContext(buildBridgeScript('data-gl-source', 'data-glide-hover', 'data-glide-selected', 4),
    { ...window, window, document, URL, console, MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver });
  const message = (origin: string) => ({ source: parent, origin, data: { type: 'glide:query', id: 7, query: 'first-container', payload: {} } });
  for (const listener of listeners.message || []) listener(message('http://evil.test'));
  expect(sent.filter(item => item.type === 'glide:query-result')).toEqual([]);
  for (const listener of listeners.message || []) listener(message('http://127.0.0.1:5173'));
  expect(sent.filter(item => item.type === 'glide:query-result')).toEqual([{ type: 'glide:query-result', id: 7, result: { parentId: 'App.tsx:3:5' } }]);
});

test('a point inside the single selected container targets it, even under another element', () => {
  const main = element('main', 'App.tsx:3:5', null, 'relative');
  const frame: any = element('div', 'App.tsx:4:7', main);
  const covering = element('li', 'App.tsx:9:11', element('ol', 'App.tsx:8:9', main));
  let descendants: any[] = [];
  frame.querySelectorAll = () => descendants;
  frame.contains = (el: any) => el === frame;
  frame.getBoundingClientRect = () => ({ left: 30, top: 40, right: 130, bottom: 90, width: 100, height: 50 });
  const win = { scrollX: 0, scrollY: 0,
    getComputedStyle: (el: any) => ({ position: el.position, display: 'block', transform: 'none' }),
    document: { elementFromPoint: () => covering, querySelectorAll: (selector: string) => selector === '[data-glide-selected]' ? [frame] : [] } };
  const run = createFrameQueries(win, attributes);
  // The offset in main, and the offset in the frame should the frame become the containing block.
  expect(run('container-at', { x: 50, y: 70 })).toEqual({ parentId: 'App.tsx:4:7', x: 40, y: 50, display: 'block', own: { x: 20, y: 30 } });
  // An absolute descendant placed against main would move if the frame became its containing block.
  descendants = [{ position: 'absolute', offsetParent: main }];
  expect(run('container-at', { x: 50, y: 70 })).toEqual({ parentId: 'App.tsx:4:7', x: 40, y: 50, display: 'block' });
  // Outside the selection, the topmost element decides.
  expect(run('container-at', { x: 200, y: 200 })).toMatchObject({ parentId: 'App.tsx:9:11' });
});
