import { describe, expect, test, vi, beforeEach } from 'vitest';
import vm from 'vm';
import { buildBridgeScript } from '../../packages/vite-plugin/src/index.js';
import { buildGlideBridgeInlineScript } from '../../packages/server/src/ws-server.js';
import { DEFAULT_CONFIG } from '../../packages/core/src/index.js';
import { isPreviewAutoLayoutWrapper } from '../../packages/core/src/window-messages.js';


describe('Bridge Script Syntax & Integrity', () => {
  test('buildBridgeScript should compile without syntax error in V8', () => {
    const scriptCode = buildBridgeScript('data-gl-source', 'data-glide-hover', 'data-glide-selected', 5);
    expect(() => new vm.Script(scriptCode)).not.toThrow();
  });

  test('buildGlideBridgeInlineScript should compile without syntax error in V8', () => {
    const raw = buildGlideBridgeInlineScript(DEFAULT_CONFIG);
    const cleaned = raw.replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '');
    expect(() => new vm.Script(cleaned)).not.toThrow();
  });

  test('the proxy injects the same bridge the Vite plugin puts in the page', () => {
    const { sourceAttribute, hoverAttribute, selectedAttribute, snapThresholdPx } = DEFAULT_CONFIG;
    expect(buildGlideBridgeInlineScript(DEFAULT_CONFIG)).toBe(`<script data-glide-bridge="1">${
      buildBridgeScript(sourceAttribute, hoverAttribute, selectedAttribute, snapThresholdPx)}</script>`);
  });

  test('buildBridgeScript should execute serializeDOMNode and sendDOMTree without runtime ReferenceError', () => {
    const scriptCode = buildBridgeScript('data-gl-source', 'data-glide-hover', 'data-glide-selected', 5);
    const messages: any[] = [];
    const sandbox = {
      window: {
        __glide_initialized__: false,
        get top() { return {}; },
        parent: {
          postMessage: (data: any) => messages.push(data)
        },
        addEventListener: () => {},
        removeEventListener: () => {},
        getComputedStyle: () => ({})
      },
      document: {
        head: { appendChild: () => {} },
        createElement: () => ({ id: '', textContent: '', appendChild: () => {} }),
        addEventListener: () => {},
        readyState: 'complete',
        body: {
          firstElementChild: {
            getAttribute: () => 'src/App.tsx:1:1'
          },
          children: [
            {
              nodeType: 1,
              tagName: 'SPAN',
              className: 'badge text-sm',
              childNodes: [{ nodeType: 3, textContent: 'New' }],
              children: [],
              getAttribute: (attr: string) => (attr === 'data-gl-source' ? 'src/App.tsx:1:1' : null),
              hasAttribute: (attr: string) => attr === 'data-gl-source',
              getBoundingClientRect: () => ({ left: 20, top: 20, right: 80, bottom: 40, width: 60, height: 20 })
            }
          ]
        },
        querySelectorAll: () => [],
        querySelector: () => null
      },
      setTimeout: (fn: any) => fn(),
      clearTimeout: () => {},
      setInterval: (fn: any) => { fn(); return 123; },
      clearInterval: () => {},
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      Math,
      String,
      console
    };
    (sandbox.window as any).window = sandbox.window;
    (sandbox.window as any).document = sandbox.document;
    (sandbox.window as any).requestAnimationFrame = sandbox.requestAnimationFrame;
    (sandbox.window as any).cancelAnimationFrame = sandbox.cancelAnimationFrame;

    const script = new vm.Script(scriptCode);
    const context = vm.createContext(sandbox);
    expect(() => script.runInContext(context)).not.toThrow();
    expect(messages.some(m => m.type === 'glide:dom-tree')).toBe(true);
    const domTreeMsg = messages.find(m => m.type === 'glide:dom-tree');
    expect(domTreeMsg.tree[0].className).toBe('badge text-sm');
  });
});


test('recognizes a marked stylesheet-backed auto layout wrapper and legacy inline wrappers', () => {
  const isWrapper = (attributes: Record<string, string>, style: Partial<CSSStyleDeclaration> = {}) =>
    isPreviewAutoLayoutWrapper({
      localName: 'div', style,
      getAttributeNames: () => Object.keys(attributes),
      getAttribute: (name: string) => attributes[name] ?? null,
    } as unknown as HTMLElement, 'data-gl-source', 'data-glide-hover', 'data-glide-selected');
  expect(isWrapper({ 'data-gl-auto-layout': '', class: 'layout' })).toBe(true);
  expect(isWrapper({ style: 'display:flex;flex-direction:column' }, { display: 'flex', flexDirection: 'column' })).toBe(true);
  expect(isWrapper({ class: 'regular', style: 'display:flex' }, { display: 'flex', flexDirection: 'column' })).toBe(false);
});
