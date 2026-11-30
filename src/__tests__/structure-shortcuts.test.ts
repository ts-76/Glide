import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { editorShortcut } from '../../packages/core/src/window-messages.js';
import { createEditorSession } from '../../packages/overlay/src/react-editor/session.js';
import type { Layer } from '../../packages/overlay/src/react-editor/editor-model.js';

beforeEach(() => vi.stubGlobal('Element', class {}));
afterEach(() => vi.unstubAllGlobals());

test.each([
  ['Delete', {}, 'delete'], ['Backspace', {}, 'delete'], ['d', { metaKey: true }, 'duplicate'],
  ['g', { ctrlKey: true }, 'group'], ['G', { metaKey: true, shiftKey: true }, 'ungroup'],
  ['c', { ctrlKey: true }, 'copy'], ['v', { metaKey: true }, 'paste'],
  ['f', {}, 'frame'], ['r', {}, 'rectangle'], ['t', {}, 'text'], ['Escape', {}, 'cancel-tool'],
  ['a', { shiftKey: true }, 'auto-layout'], ['z', { ctrlKey: true }, 'undo'],
  ['Z', { metaKey: true, shiftKey: true }, 'redo'],
  ['d', {}, undefined], ['C', { ctrlKey: true, shiftKey: true }, undefined],
  ['f', { altKey: true }, undefined], ['f', { isComposing: true }, undefined],
])('maps %s with %j to %s', (key, modifiers, action) => {
  expect(editorShortcut({ key, ...modifiers } as KeyboardEvent)).toBe(action);
});

test('preserves native clipboard, deletion and typing inside editable elements', () => {
  class EditingElement {
    closest(selector: string) { return selector.includes('[contenteditable]') ? this : null; }
  }
  vi.stubGlobal('Element', EditingElement);
  for (const key of ['Delete', 'Backspace', 'c', 'v', 'f', 'r', 't']) {
    expect(editorShortcut({ key, target: new EditingElement() } as unknown as KeyboardEvent)).toBeUndefined();
    expect(editorShortcut({ key, ctrlKey: true, target: new EditingElement() } as unknown as KeyboardEvent)).toBeUndefined();
  }
});

const file = '/fixture/App.tsx';
const origin = 'http://localhost:4321';
function layer(instanceId: string, column: number, name = 'span', children: Layer[] = []): Layer {
  return { id: `${file}:1:${column}`, instanceId, name, children };
}

function connect(layers: Layer[]) {
  const win = new EventTarget();
  const sent: any[] = [];
  const posted: any[] = [];
  const socket = {
    readyState: 1, onopen: () => {}, onmessage: (_event: MessageEvent) => {},
    send: (value: string) => sent.push(JSON.parse(value)), close() {},
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('WebSocket', Object.assign(function () { return socket; }, { OPEN: 1 }));
  const contentWindow = { postMessage: (message: object) => posted.push(message) };
  const editor = createEditorSession({ token: 'fixture', previewUrl: origin, hosted: true }, new URL(origin) as unknown as Location);
  editor.attachFrame({ contentWindow } as unknown as HTMLIFrameElement);
  const stop = editor.start();
  function server(data: object) { socket.onmessage({ data: JSON.stringify(data) } as MessageEvent); }
  function preview(data: object) { win.dispatchEvent(Object.assign(new Event('message'), { source: contentWindow, origin, data })); }
  function select(target: Layer, isShift = false) {
    preview({ type: 'glide:overlay', source: target.id, instanceId: target.instanceId, isShift,
      computedStyles: { tagName: target.name, display: 'block' } });
  }
  function saved(batchId: string, moves: [Layer, Layer][]) {
    server({ type: 'status', transactionId: batchId, success: true, changedFiles: [{ path: file, newDigest: 'after' }],
      selectionRemaps: moves.map(([before, after]) => ({ oldSourceId: before.id, newHash: 'aa', newCoordinates: { line: 1, column: Number(after.id.split(':').at(-1)) } })) });
  }
  server({ type: 'authenticated' });
  preview({ type: 'glide:ready' });
  preview({ type: 'glide:dom-tree', tree: layers, rendered: true });
  return { editor, stop, sent, posted, server, preview, select, saved };
}

test('groups adjacent siblings via a single transaction, then selects the wrapper after render', async () => {
  const a = layer('a', 7), b = layer('b', 20);
  const parent = layer('root', 1, 'main', [a, b]);
  const f = connect([parent]);
  try {
    f.select(a);
    f.select(b, true);
    f.server({ type: 'tree', file, requestedFile: file, digest: 'before' });
    expect(f.editor.canRunStructureAction('duplicate')).toBe(false);
    const saving = f.editor.runStructureAction('group');
    const batch = f.sent.at(-1);
    expect(batch).toMatchObject({ type: 'batch-edit', edits: [
      { file, expectedDigest: 'before', change: { type: 'group', sources: [a.id, b.id] } },
    ] });
    const a2 = layer('new-a', 12), b2 = layer('new-b', 25);
    const group = layer('wrapper', 7, 'div', [a2, b2]);
    const newRoot = layer('new-root', 1, 'main', [group]);
    f.preview({ type: 'glide:dom-tree', tree: [newRoot], rendered: true });
    f.saved(batch.batchId, [[parent, newRoot], [a, a2], [b, b2]]);
    await saving;
    expect(f.posted.at(-1)).toMatchObject({ type: 'glide:select-element-by-id', instanceId: group.instanceId });
  } finally { f.stop(); }
});

async function provideInsertStyles(f: ReturnType<typeof connect>) {
  await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('inspect-style-sources'));
  const request = f.sent.at(-1);
  f.server({ type: 'style-sources', requestId: request.requestId, sources: {
    digest: 'before', tailwind: { available: true, classes: [], breakpoints: [] }, stylex: [], cssModules: [],
    staticClasses: [], stylesheets: [], suggestedClass: { className: 'app-main', moduleKey: 'main' },
  } });
  f.preview({ type: 'glide:inspector-rules-result', requestId: f.posted.at(-1).requestId, rules: [], stylesheets: [] });
  await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('batch-edit'));
}

test.each([['flex', false], ['block', true]] as const)('inserts a drag into a %s container', async (display, positioned) => {
  const parent = layer('root', 1, 'main');
  const f = connect([parent]);
  try {
    f.editor.setInsertTool('rectangle');
    const saving = f.editor.insertOnCanvas('rectangle', { x: 90, y: 80 }, { x: 40, y: 110 }, true, false);
    const query = f.posted.at(-1);
    expect(query).toMatchObject({ type: 'glide:query', query: 'container-at', payload: { x: 90, y: 80 } });
    f.preview({ type: 'glide:query-result', id: query.id,
      result: { parentId: parent.id, display, x: 70, y: 60, own: { x: 55, y: 20 } } });
    await Promise.resolve();
    f.server({ type: 'tree', file, requestedFile: file, digest: 'before' });
    await provideInsertStyles(f);
    const batch = f.sent.at(-1);
    const change = { type: 'insert', styleTarget: { kind: 'tailwind' }, elementType: 'rectangle', width: 50, height: 30,
      ...(positioned && { x: 20, y: 60, parentX: 5, parentY: 20 }) };
    expect(batch.edits[0].change).toEqual(change);
    const inserted = layer('rectangle', 7, 'div');
    const newRoot = layer('new-root', 1, 'main', [inserted]);
    f.saved(batch.batchId, [[parent, newRoot]]);
    f.preview({ type: 'glide:dom-tree', tree: [newRoot], rendered: true });
    await saving;
    expect(f.editor.getSnapshot().insertTool).toBeNull();
    expect(f.posted.at(-1)).toMatchObject({ type: 'glide:select-element-by-id', instanceId: inserted.instanceId });
  } finally { f.stop(); }
});

test('copies without a write and pastes the same-file source in one transaction', async () => {
  const source = layer('copy', 7);
  const container = layer('destination', 20, 'section');
  const parent = layer('root', 1, 'main', [source, container]);
  const f = connect([parent]);
  try {
    f.select(source);
    f.server({ type: 'tree', file, requestedFile: file, digest: 'before' });
    const writesBeforeCopy = f.sent.length;
    await f.editor.runStructureAction('copy');
    expect(f.sent).toHaveLength(writesBeforeCopy);
    f.select(container);
    const saving = f.editor.runStructureAction('paste');
    const batch = f.sent.at(-1);
    expect(batch).toMatchObject({ type: 'batch-edit', edits: [
      { column: 20, expectedDigest: 'before', change: { type: 'paste', source: source.id } },
    ] });
    const pasted = layer('pasted', 30);
    const destination = layer('new-destination', 20, 'section', [pasted]);
    const newRoot = layer('new-root', 1, 'main', [source, destination]);
    f.saved(batch.batchId, [[parent, newRoot], [source, source], [container, destination]]);
    f.preview({ type: 'glide:dom-tree', tree: [newRoot], rendered: true });
    await saving;
    expect(f.posted.at(-1)).toMatchObject({ type: 'glide:select-element-by-id', instanceId: pasted.instanceId });
  } finally { f.stop(); }
});

test('cancels an insert that is waiting for the preview', async () => {
  const parent = layer('root', 1, 'main');
  const f = connect([parent]);
  try {
    f.editor.setInsertTool('text');
    const start = { x: 5, y: 5 };
    const saving = f.editor.insertOnCanvas('text', start, start, false, false);
    const query = f.posted.at(-1);
    f.preview({ type: 'glide:editor-shortcut', action: 'cancel-tool' });
    f.preview({ type: 'glide:query-result', id: query.id, result: { parentId: parent.id, ...start } });
    await saving;
    expect(f.editor.getSnapshot().insertTool).toBeNull();
    expect(f.sent.some(message => message.type === 'batch-edit')).toBe(false);
  } finally { f.stop(); }
});

test('a refresh sent before a structural edit cleared the selection does not bring it back', async () => {
  const a = layer('a', 7), b = layer('b', 20);
  const parent = layer('root', 1, 'main', [a, b]);
  const f = connect([parent]);
  try {
    f.select(a);
    f.server({ type: 'tree', file, requestedFile: file, digest: 'before' });
    const saving = f.editor.runStructureAction('duplicate');
    const batch = f.sent.at(-1);
    const copy = layer('copy', 14), b2 = layer('new-b', 28);
    const newRoot = layer('new-root', 1, 'main', [a, copy, b2]);
    f.saved(batch.batchId, [[parent, newRoot], [a, a], [b, b2]]);
    await saving;
    // The page reported the old selection before it received the clear.
    f.preview({ type: 'glide:overlay', source: a.id, instanceId: a.instanceId, refresh: true,
      computedStyles: { tagName: 'span', display: 'inline' } });
    expect(f.editor.getSnapshot().selection).toBeNull();
    // The reload renders the new tree twice; the duplicate stays the selection.
    f.preview({ type: 'glide:ready' });
    f.preview({ type: 'glide:dom-tree', tree: [newRoot], rendered: true });
    f.preview({ type: 'glide:dom-tree', tree: [newRoot], rendered: true });
    const selects = f.posted.filter(message => message.type === 'glide:select-element-by-id');
    expect(selects.at(-1)).toMatchObject({ instanceId: copy.instanceId });
  } finally { f.stop(); }
});

test('an insert waits for the editor tree when the page answers during a reload', async () => {
  const parent = layer('root', 1, 'main');
  const f = connect([parent]);
  try {
    // Vite's reload reports an empty tree before the page renders again.
    f.preview({ type: 'glide:dom-tree', tree: [], rendered: true });
    f.editor.setInsertTool('rectangle');
    const saving = f.editor.insertOnCanvas('rectangle', { x: 90, y: 80 }, { x: 40, y: 110 }, true, false);
    const query = f.posted.at(-1);
    f.preview({ type: 'glide:query-result', id: query.id, result: { parentId: parent.id, display: 'flex', x: 70, y: 60 } });
    await new Promise(resolve => setTimeout(resolve, 120));
    f.preview({ type: 'glide:dom-tree', tree: [parent], rendered: true });
    await vi.waitFor(() => expect(f.sent.some(message => message.type === 'get-tree')).toBe(true));
    f.server({ type: 'tree', file, requestedFile: file, digest: 'before' });
    await provideInsertStyles(f);
    expect(f.sent.at(-1).edits[0].change).toMatchObject({ type: 'insert', elementType: 'rectangle' });
    expect(f.editor.getSnapshot().actionError).toBeNull();
    const inserted = layer('rectangle', 7, 'div');
    const newRoot = layer('new-root', 1, 'main', [inserted]);
    f.saved(f.sent.at(-1).batchId, [[parent, newRoot]]);
    f.preview({ type: 'glide:dom-tree', tree: [newRoot], rendered: true });
    await saving;
  } finally { f.stop(); }
});
