// Regressions found by driving the editor in the five glide-test-apps.
import vm from 'node:vm';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { parse } from '@babel/parser';
import { describe, expect, test } from 'vitest';
import { buildBridgeScript } from '../../packages/vite-plugin/src/index.js';
import { buildGlideBridgeInlineScript } from '../../packages/server/src/ws-server.js';
import { transformTemplateBatch } from '../../packages/server/src/template-mutations.js';
import { transformJSXBatch } from '../../packages/ast-writer/src/index.js';
import { DEFAULT_CONFIG, loadTailwindTheme } from '../../packages/core/src/index.js';

describe('served scripts', () => {
  // A template literal drops the backslash of an escape it does not know: `/\d+/` reaches the browser as `/d+/`.
  test.each([
    ['packages/server/src/ws-server.ts', 'return `<script data-glide-bridge="1">', '<\\/script>`'],
  ])('no backslash escape in the %s template is silently dropped', (file, start, end) => {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const from = lines.findIndex(line => line.trim() === start.trim());
    const to = lines.findIndex((line, index) => index > from && line === end);
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const dropped = lines.slice(from, to).flatMap((line, index) =>
      [...line.matchAll(/(\\+)([sdwSDWbB.()+*?^|/[\]{}-])/g)].filter(m => m[1].length % 2 === 1).map(() => `${from + index + 1}: ${line.trim()}`));
    expect(dropped).toEqual([]);
  });

  const bridges: [string, () => string][] = [
    ['vite bridge', () => buildBridgeScript('data-gl-source', 'data-glide-hover', 'data-glide-selected', 5)],
    ['server bridge', () => buildGlideBridgeInlineScript(DEFAULT_CONFIG).replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '')],
  ];

  /** Runs a bridge against one stamped element; returns the posted messages and registered listeners. */
  function runBridge(code: string, text: string) {
    const messages: any[] = [], listeners: Record<string, Function[]> = {}, observers: Function[] = [], frames: Function[] = [];
    const on = (type: string, fn: Function) => { (listeners[type] ||= []).push(fn); };
    const attributes = new Map([['data-gl-source', 'src/App.tsx:10:5']]);
    class HTMLElement {}
    const el: any = Object.assign(new HTMLElement(), {
      nodeType: 1, tagName: 'DIV', className: 'box', childNodes: [{ nodeType: 3, textContent: text }], children: [], parentNode: null,
      getAttribute: (name: string) => attributes.get(name) ?? null, hasAttribute: (name: string) => attributes.has(name),
      setAttribute: (name: string, value: string) => attributes.set(name, value), removeAttribute: (name: string) => attributes.delete(name),
      closest: (selector: string) => (/contenteditable|data-glide-bridge/.test(selector) ? null : el),
      getBoundingClientRect: () => ({ left: 10, top: 10, right: 110, bottom: 50, width: 100, height: 40 }),
    });
    const window: any = {
      __glide_initialized__: false, get top() { return {}; }, parent: { postMessage: (data: any) => messages.push(data) },
      addEventListener: on, removeEventListener: () => {}, getComputedStyle: () => ({}), getSelection: () => null,
    };
    const stamped = [el];
    const document: any = {
      head: { appendChild: () => {} }, createElement: () => ({ id: '', textContent: '', appendChild: () => {} }),
      addEventListener: on, removeEventListener: () => {}, readyState: 'complete',
      documentElement: { setAttribute: () => {}, removeAttribute: () => {}, hasAttribute: () => false },
      body: { children: [el], firstElementChild: el }, querySelector: () => null,
      querySelectorAll: (selector: string) => (selector === '[data-gl-source]' ? stamped : []),
      elementFromPoint: () => el, createRange: () => ({ selectNodeContents() {} }),
    };
    const requestAnimationFrame = (fn: Function) => frames.push(fn);
    const MutationObserver = class { constructor(fn: Function) { observers.push(fn); } observe() {} disconnect() {} };
    // Runs at once and returns null, so a throttle that clears its timer inside the callback sees it cleared.
    const context = vm.createContext({ window, document, HTMLElement, setTimeout: (fn: any) => { fn(); return null; }, clearTimeout: () => {},
      setInterval: () => 1, clearInterval: () => {}, requestAnimationFrame, cancelAnimationFrame: () => {}, MutationObserver, Math, String, console });
    Object.assign(window, { window, document, requestAnimationFrame, cancelAnimationFrame: () => {}, MutationObserver });
    vm.runInContext(code, context);
    const flush = () => frames.splice(0).forEach(fn => fn(0));
    const click = () => (listeners.pointerdown || listeners.mousedown || []).forEach(listener => listener({ target: el, shiftKey: false,
      ctrlKey: false, metaKey: false, button: 0, clientX: 20, clientY: 20, pointerId: 1, preventDefault() {}, stopPropagation() {} }));
    return { messages, listeners, el, observers, flush, click, stamped };
  }

  test.each(bridges)('the %s keeps the selection when a remount after a save moves its stamp', (_name, script) => {
    const { messages, observers, el, flush, click, stamped } = runBridge(script(), 'Box');
    click();
    flush();
    messages.length = 0;
    // Svelte remounts the component: the node is replaced, and the save moved its stamp two columns on.
    const attributes = new Map([['data-gl-source', 'src/App.tsx:10:7']]);
    const remounted = { ...el, isConnected: true, getAttribute: (name: string) => attributes.get(name) ?? null,
      hasAttribute: (name: string) => attributes.has(name), setAttribute: (name: string, value: string) => attributes.set(name, value),
      removeAttribute: (name: string) => attributes.delete(name) };
    el.isConnected = false;
    stamped.splice(0, 1, remounted);
    observers.forEach(fn => fn([{ type: 'childList', target: remounted }]));
    flush();
    expect(messages.some(m => m.type === 'glide:clear-selection')).toBe(false);
    expect(messages.filter(m => m.type === 'glide:overlay' && !m.isHover).map(m => m.source)).toContain('src/App.tsx:10:7');
  });

  test.each(bridges)('the %s reports a re-render before it re-reports the selection', (_name, script) => {
    const { messages, observers, el, flush, click } = runBridge(script(), 'Box');
    click();
    flush();
    messages.length = 0;
    observers.forEach(fn => fn([{ type: 'attributes', attributeName: 'data-gl-source', target: el }]));
    flush();
    const kinds = messages.map(m => (m.type === 'glide:overlay' && !m.isHover ? 'selection' : m.type));
    expect(kinds).toContain('glide:dom-tree');
    expect(kinds).toContain('selection');
    expect(kinds.indexOf('glide:dom-tree')).toBeLessThan(kinds.indexOf('selection'));
    expect(messages.find(m => m.type === 'glide:dom-tree').rendered).toBe(true);
  });

  test.each(bridges)('the %s does not report a class-only change as a re-render of the source', (_name, script) => {
    const { messages, observers, el, flush, click } = runBridge(script(), 'Box');
    click();
    flush();
    messages.length = 0;
    // The editor's optimistic preview changes classes, and Tailwind's CSS update swaps a <style>, before the save reaches the page.
    const style = { nodeType: 1, hasAttribute: () => false, querySelector: () => null };
    observers.forEach(fn => fn([{ type: 'attributes', attributeName: 'class', target: el },
      { type: 'childList', target: el, addedNodes: [style], removedNodes: [] }]));
    flush();
    expect(messages.filter(m => m.type === 'glide:dom-tree').every(m => !m.rendered)).toBe(true);
    messages.length = 0;
    // A remount adds stamped elements: that is a re-render.
    const section = { nodeType: 1, hasAttribute: () => false, querySelector: (selector: string) => (selector === '[data-gl-source]' ? el : null) };
    observers.forEach(fn => fn([{ type: 'childList', target: el, addedNodes: [section], removedNodes: [] }]));
    flush();
    expect(messages.filter(m => m.type === 'glide:dom-tree').some(m => m.rendered)).toBe(true);
    messages.length = 0;
    // React deletes the first of several boxes by reusing the nodes in place and removing the last one:
    // no stamp changes and nothing is added, but a stamped element is removed.
    observers.forEach(fn => fn([{ type: 'childList', target: el, addedNodes: [], removedNodes: [section] }]));
    flush();
    expect(messages.filter(m => m.type === 'glide:dom-tree').some(m => m.rendered)).toBe(true);
  });

  test.each(bridges)('the %s keeps the space between edited text and the page text next to it', (_name, script) => {
    const edit = (text: string, typed: string, next: string) => {
      const { messages, listeners, el } = runBridge(script(), text);
      const handlers: Record<string, Function> = {};
      Object.assign(el, { textContent: text, style: {}, focus() {}, blur() { handlers.blur?.(); },
        addEventListener: (type: string, fn: Function) => { handlers[type] = fn; }, removeEventListener() {},
        nextSibling: { nodeType: 3, nodeValue: next } });
      for (const listener of listeners.dblclick || []) listener({ target: el, clientX: 20, clientY: 20, preventDefault() {}, stopPropagation() {} });
      el.textContent = typed;
      handlers.blur?.();
      const edit = messages.find(m => m.type === 'glide:inline-text-edit');
      expect(edit).toMatchObject({ previousValue: text, instanceId: expect.any(String) });
      return edit.value;
    };
    expect(edit('Hello ', 'Welcome', 'world')).toBe('Welcome ');
    expect(edit('Hello ', 'Welcome', ' world')).toBe('Welcome');
    expect(edit('Hello', 'Welcome', 'world')).toBe('Welcome');
  });

  test.each(bridges)('the %s keeps the letter s in layer text', (_name, script) => {
    const { messages } = runBridge(script(), 'Responsive  box');
    expect(messages.find(m => m.type === 'glide:dom-tree').tree[0].text).toBe('Responsive box');
  });

  test.each(bridges)('the %s marks its repeated selection reports as refreshes', (_name, script) => {
    const { messages, listeners, el } = runBridge(script(), 'Box');
    const pointerdown = { target: el, shiftKey: false, ctrlKey: false, metaKey: false, button: 0, clientX: 20, clientY: 20, pointerId: 1,
      preventDefault() {}, stopPropagation() {} };
    for (const listener of listeners.pointerdown || listeners.mousedown || []) listener(pointerdown);
    const clicked = messages.filter(m => m.type === 'glide:overlay' && !m.isHover);
    expect(clicked.length).toBeGreaterThan(0);
    expect(clicked.every(m => !m.refresh)).toBe(true);
    messages.length = 0;
    for (const listener of listeners.scroll || []) listener({});
    const refreshed = messages.filter(m => m.type === 'glide:overlay' && !m.isHover);
    expect(refreshed.length).toBeGreaterThan(0);
    expect(refreshed.every(m => m.refresh === true)).toBe(true);
  });
});

describe('text edits', () => {
  const theme = loadTailwindTheme(os.tmpdir());
  const jsx = (code: string, value: string) =>
    transformJSXBatch(code, [{ line: 1, column: code.indexOf('<p') + 1, change: { type: 'text', value } }], { theme }).code;
  const template = (file: string, code: string, line: number, column: number, value: string) =>
    transformTemplateBatch(file, code, [{ line, column, change: { type: 'text', value } }], theme).code;

  test('a space typed at the end of the text does not stick to the next value', () => {
    expect(jsx('const A = () => <p>Typed </p>;', 'Typed h')).toBe('const A = () => <p>Typed h</p>;');
    expect(template('A.vue', '<template>\n  <p>Typed </p>\n</template>\n', 2, 3, 'Typed h')).toBe('<template>\n  <p>Typed h</p>\n</template>\n');
    expect(template('A.svelte', '<p>Typed </p>\n', 1, 1, 'Typed h')).toBe('<p>Typed h</p>\n');
    expect(template('A.astro', '<p>Typed </p>\n', 1, 1, 'Typed h')).toBe('<p>Typed h</p>\n');
    expect(template('index.html', '<p> Typed</p>\n', 1, 1, 'Typed')).toBe('<p>Typed</p>\n');
  });

  test('a space between the text and a sibling element is kept', () => {
    expect(jsx('const A = () => <p>Hello <b>x</b></p>;', 'Welcome')).toBe('const A = () => <p>Welcome <b>x</b></p>;');
    expect(template('A.vue', '<template>\n  <p>Hello <b>x</b></p>\n</template>\n', 2, 3, 'Welcome'))
      .toBe('<template>\n  <p>Welcome <b>x</b></p>\n</template>\n');
    expect(template('A.svelte', '<p><b>x</b> Hello</p>\n', 1, 1, 'Welcome')).toBe('<p><b>x</b> Welcome</p>\n');
  });

  test('line breaks around the text are kept as formatting', () => {
    expect(jsx('const A = () => <p>\n  Hello\n</p>;', 'Bye')).toBe('const A = () => <p>\n  Bye\n</p>;');
    expect(template('A.vue', '<template>\n  <p>\n    Hello\n  </p>\n</template>\n', 2, 3, 'Bye'))
      .toBe('<template>\n  <p>\n    Bye\n  </p>\n</template>\n');
    expect(template('A.svelte', '<p>\n  Hello\n</p>\n', 1, 1, 'Bye')).toBe('<p>\n  Bye\n</p>\n');
    expect(template('index.html', '<p>\n  Hello\n</p>\n', 1, 1, 'Bye')).toBe('<p>\n  Bye\n</p>\n');
  });
});
