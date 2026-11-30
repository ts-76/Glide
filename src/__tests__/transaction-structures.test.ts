import { afterEach, expect, test } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse } from '@babel/parser';
import { MutationService, contentDigest } from '../../packages/server/src/mutation-service.js';
import { HistoryStore } from '../../packages/server/src/history-manager.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const source = 'const App = () => <main><section><span>A</span><span>B</span></section><aside /></main>; // keep';
function fixture(code = source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glide-structure-'));
  roots.push(root);
  const file = path.join(root, 'App.tsx');
  fs.writeFileSync(file, code);
  const history = new HistoryStore();
  const service = new MutationService(root, { onPersist: diffs => history.push({ description: 'Structure', diffs }) });
  const ref = (tag: string) => `App.tsx:1:${code.indexOf(tag) + 1}`;
  const op = (tag: string, change: any) => ({ operationId: 'one', filePath: 'App.tsx', expectedDigest: contentDigest(code), line: 1, column: code.indexOf(tag) + 1, change });
  return { root, file, history, service, ref, op, read: () => fs.readFileSync(file, 'utf8') };
}

test.each(['delete', 'duplicate', 'paste', 'insert', 'group', 'ungroup', 'reorder', 'reorder-sibling', 'reparent', 'arrange'])('%s persists valid source and has retry-safe undo/redo', async kind => {
  const baseline = kind === 'ungroup' ? source.replaceAll('section', 'div') : source;
  const f = fixture(baseline);
  const target = ['paste', 'insert'].includes(kind) ? '<aside' : kind === 'ungroup' ? '<div' : '<span>A';
  const changes: Record<string, any> = {
    delete: { type: kind }, duplicate: { type: kind }, paste: { type: kind, source: f.ref('<span>A') },
    insert: { type: kind, elementType: 'rectangle', width: 120, height: 80, styleTarget: { kind: 'tailwind' } },
    group: { type: kind, sources: [f.ref('<span>A'), f.ref('<span>B')] }, ungroup: { type: kind },
    reorder: { type: kind, parentId: f.ref('<section'), siblingId: f.ref('<span>B'), position: 'after' },
    'reorder-sibling': { type: kind, siblingId: f.ref('<span>B'), position: 'after' },
    reparent: { type: kind, parentId: f.ref('<aside') }, arrange: { type: kind, action: 'front' },
  };
  const result = await f.service.execute('change', [f.op(target, changes[kind])]);
  expect(result.success, result.error).toBe(true);
  const updated = f.read();
  expect(() => parse(updated, { sourceType: 'module', plugins: ['jsx', 'typescript'] })).not.toThrow();
  expect(updated).toContain('// keep');
  expect(updated).not.toBe(baseline);
  if (kind === 'delete') { expect(updated).not.toContain('>A</span>'); expect(result.deletedSourceIds).toContain(f.ref('<span>A')); }
  if (['duplicate', 'paste'].includes(kind)) expect(updated.match(/>A<\/span>/g)).toHaveLength(2);
  if (['reorder', 'reorder-sibling', 'arrange'].includes(kind)) expect(updated.indexOf('>B</span>')).toBeLessThan(updated.indexOf('>A</span>'));
  if (kind === 'insert') expect(updated).toMatch(/className="[^"]*w-(?:\[120px\]|30)/);
  const undo = await f.service.restoreHistory('undo', f.history, 'undo');
  expect(undo.success, undo.error).toBe(true);
  expect(f.read()).toBe(baseline);
  expect(await f.service.restoreHistory('undo', f.history, 'undo')).toEqual(undo);
  expect(f.history.getState().currentIndex).toBe(-1);
  expect((await f.service.restoreHistory('redo', f.history, 'redo')).success).toBe(true);
  expect(f.read()).toBe(updated);
});

test.each([
  ['delete', '<main', { type: 'delete' }],
  ['cycle', '<section', { type: 'reparent', parentId: 'App.tsx:1:33' }],
  ['unknown', '<span>A', { type: 'not-an-operation' }],
  ['cross-file', '<aside', { type: 'paste', source: '../other/App.tsx:1:1' }],
  ['bad-target', '<span>A', { type: 'reorder', parentId: 'App.tsx:1:99999' }],
])('rejects %s without source or history changes', async (_name, tag, change) => {
  const f = fixture();
  const result = await f.service.execute('bad', [f.op(tag as string, change)]);
  expect(result.success).toBe(false);
  expect(f.read()).toBe(source);
  expect(f.history.getState().stack).toHaveLength(0);
});

test.each([
  ['a different parent', '<section><span>A</span></section><aside><span>B</span></aside>'],
  ['an interleaved expression', '<section><span>A</span>{item}<span>B</span></section>'],
  ['interleaved text', '<section><span>A</span>plain text<span>B</span></section>'],
])('rejects dragging across %s without saving', async (_name, children) => {
  const code = `const App = () => <main>${children}</main>;`;
  const f = fixture(code);
  const result = await f.service.execute('blocked', [f.op('<span>A', {
    type: 'reorder-sibling', siblingId: f.ref('<span>B'), position: 'after',
  })]);
  expect(result.success).toBe(false);
  expect(f.read()).toBe(code);
  expect(f.history.getState().stack).toHaveLength(0);
});

test.each(['before', 'after'])('moves a subtree %s a sibling in a different parent and remaps it', async position => {
  const code = 'const App = () => <main><section><div><strong>Nested</strong></div></section><aside><p>Stay</p></aside></main>;';
  const f = fixture(code);
  const result = await f.service.execute('move', [f.op('<div', {
    type: 'reparent', parentId: f.ref('<aside'), siblingId: f.ref('<p'), position,
  })]);
  expect(result.success, result.error).toBe(true);
  const updated = f.read();
  expect(updated).toMatch(/<section>\s*<\/section>/);
  const moved = '<div><strong>Nested</strong></div>';
  const aside = updated.slice(updated.indexOf('<aside>'), updated.indexOf('</aside>'));
  expect(aside).toContain(moved);
  const movedBeforeAnchor = aside.indexOf(moved) < aside.indexOf('<p>Stay</p>');
  expect(movedBeforeAnchor).toBe(position === 'before');
  const selectedSource = result.selectionRemaps!.find(remap => remap.oldSourceId === f.ref('<div'));
  const descendant = result.selectionRemaps!.find(remap => remap.oldSourceId === f.ref('<strong'));
  expect(selectedSource).toBeDefined();
  expect(descendant).toBeDefined();
  expect((await f.service.restoreHistory('undo', f.history, 'undo')).success).toBe(true);
  expect(f.read()).toBe(code);
  expect((await f.service.restoreHistory('redo', f.history, 'redo')).success).toBe(true);
  expect(f.read()).toBe(updated);
});

test('rejects reparenting relative to a sibling outside the destination', async () => {
  const f = fixture();
  const result = await f.service.execute('move', [f.op('<span>A', {
    type: 'reparent', parentId: f.ref('<aside'), siblingId: f.ref('<span>B'), position: 'before',
  })]);
  expect(result.error).toContain('The sibling must belong to the destination.');
  expect(f.read()).toBe(source);
  expect(f.history.getState().stack).toHaveLength(0);
});

test.each(['<button id="same">A</button>', '<Button {...props} />', '<button>{readValue()}</button>'])('rejects unsafe copy of %s', async element => {
  const code = `const App = () => <main>${element}</main>;`;
  const f = fixture(code);
  const result = await f.service.execute('copy', [f.op(element, { type: 'duplicate' })]);
  expect(result.error).toContain('UNSUPPORTED_OPERATION');
  expect(f.read()).toBe(code);
});

test('rejects the legacy inline movement operation without creating a sidecar', async () => {
  const f = fixture();
  const result = await f.service.execute('move', [f.op('<span>A', { type: 'position', value: { position: 'relative', left: '12px', top: '8px' } })]);
  expect(result.error).toMatch(/^INLINE_STYLE_DISABLED:/);
  expect(f.read()).toBe(source);
  expect(fs.readdirSync(f.root)).toEqual(['App.tsx']);
});

test.each([
  ['layout.css', "import './layout.css'; ", '.app-div', 'className="app-div-2"', '.app-div-2'],
  ['layout.module.scss', "import * as styles from './layout.module.scss'; ", '.div', 'className={styles.div2}', '.div2'],
])('inserts into %s and reverts JSX and CSS in one history step', async (file, importLine, existing, attribute, selector) => {
  const baseline = importLine + source;
  const f = fixture(baseline);
  const cssFile = path.join(f.root, file);
  const css = `${existing} { color: red; }\n`;
  fs.writeFileSync(cssFile, css);
  const styleTarget = { kind: 'stylesheet', file };
  const result = await f.service.execute('insert', [f.op('<aside', {
    type: 'insert', elementType: 'ellipse', width: 120, height: 80, x: 15, y: 20, styleTarget,
  })]);
  expect(result.success, result.error).toBe(true);
  expect(result.changedFiles).toHaveLength(2);
  expect(f.read()).toContain(attribute);
  expect(f.read()).not.toContain('style=');
  const authored = fs.readFileSync(cssFile, 'utf8');
  expect(authored).toContain(selector);
  for (const declaration of ['width: 120px', 'height: 80px', 'border-radius: 50%', 'position: absolute', 'left: 15px', 'top: 20px']) {
    expect(authored).toContain(declaration);
  }
  expect(await f.service.restoreHistory('undo', f.history, 'undo')).toMatchObject({ success: true });
  expect(f.read()).toBe(baseline);
  expect(fs.readFileSync(cssFile, 'utf8')).toBe(css);
});

test('requires a style target for insertion and an imported binding for a CSS Module target', async () => {
  const f = fixture();
  const cssFile = path.join(f.root, 'layout.module.css');
  fs.writeFileSync(cssFile, '');
  const insert = { type: 'insert', elementType: 'rectangle' };
  expect(await f.service.execute('insert-without-target', [f.op('<aside', insert)]))
    .toMatchObject({ success: false, error: expect.stringMatching(/^INLINE_STYLE_DISABLED:/) });
  expect(await f.service.execute('insert-without-import', [f.op('<aside', {
    ...insert, styleTarget: { kind: 'stylesheet', file: 'layout.module.css' },
  })])).toMatchObject({ success: false, error: expect.stringMatching(/^INVALID_TARGET:/) });
  expect(f.read()).toBe(source);
  expect(fs.readFileSync(cssFile, 'utf8')).toBe('');
  expect(f.history.getState().stack).toHaveLength(0);
});

test('accepts an absolute loaded stylesheet only within the project', async () => {
  const f = fixture();
  const inside = path.join(fs.realpathSync(f.root), 'layout.css');
  const outside = path.join(fixture().root, 'layout.css');
  fs.writeFileSync(inside, '');
  fs.writeFileSync(outside, '');
  const op = (file: string) => f.op('<aside', { type: 'insert', elementType: 'frame', styleTarget: { kind: 'stylesheet', file } });
  expect(await f.service.execute('outside', [op(outside)]))
    .toMatchObject({ success: false, error: expect.stringMatching(/^INVALID_PATH:/), changedFiles: [] });
  expect(f.read()).toBe(source);
  expect(fs.readFileSync(outside, 'utf8')).toBe('');
  expect(await f.service.execute('inside', [op(inside)])).toMatchObject({ success: true });
  expect(f.read()).toContain('className="app-div"');
  expect(fs.readFileSync(inside, 'utf8')).toContain('.app-div');
});

test('adds and removes a marked auto-layout wrapper with a stylesheet class', async () => {
  const f = fixture();
  const file = 'layout.css';
  fs.writeFileSync(path.join(f.root, file), '');
  const wrapper = await f.service.execute('wrap', [f.op('<span>A', {
    type: 'auto-layout', sources: [f.ref('<span>A'), f.ref('<span>B')], direction: 'column', styleTarget: { kind: 'stylesheet', file },
  })]);
  expect(wrapper.success, wrapper.error).toBe(true);
  const current = f.read();
  expect(current).toContain('<div data-gl-auto-layout="" className="app-div">');
  expect(fs.readFileSync(path.join(f.root, file), 'utf8')).toMatch(/display:\s*flex;\s*flex-direction:\s*column/);
  const offset = current.slice(0, current.indexOf('<div data-gl-auto-layout')).split('\n');
  const unwrapped = await f.service.execute('unwrap', [{ ...f.op('<span>A', { type: 'remove-auto-layout' }),
    expectedDigest: contentDigest(current), line: offset.length, column: offset.at(-1)!.length + 1 }]);
  expect(unwrapped.success, unwrapped.error).toBe(true);
  expect(f.read()).not.toContain('data-gl-auto-layout');
  expect(f.read()).toContain('<span>A</span><span>B</span>');
});

test.each(['paste', 'reparent'])('rejects %s of a component reference across lexical scopes', async type => {
  const code = 'const A = () => { const Widget = () => <span />; return <main><Widget /></main>; }; const B = () => <aside />;';
  const f = fixture(code);
  const change = type === 'paste' ? { type, source: f.ref('<Widget') } : { type, parentId: f.ref('<aside') };
  const result = await f.service.execute('scope', [f.op(type === 'paste' ? '<aside' : '<Widget', change)]);
  expect(result.error).toContain('lexical bindings');
  expect(f.read()).toBe(code);
  expect(f.history.getState().stack).toHaveLength(0);
});

test.each(['children="existing"', 'dangerouslySetInnerHTML={{ __html: "existing" }}', '{...props}'])('rejects insertion into a destination controlled by %s', async attributes => {
  const code = `const App = () => <main><aside ${attributes} /></main>;`;
  const f = fixture(code);
  const result = await f.service.execute('insert', [f.op('<aside', { type: 'insert', elementType: 'rectangle' })]);
  expect(result.error).toContain('Destination children');
  expect(f.read()).toBe(code);
});

test('remaps original siblings across duplication without assigning the copy their identity', async () => {
  const f = fixture();
  const result = await f.service.execute('duplicate', [f.op('<span>A', { type: 'duplicate' })]);
  expect(result.success, result.error).toBe(true);
  const mappedA = result.selectionRemaps.find(item => item.oldSourceId === f.ref('<span>A'))!;
  const mappedB = result.selectionRemaps.find(item => item.oldSourceId === f.ref('<span>B'))!;
  const next = await f.service.execute('edit-original', [{ operationId: 'edit', filePath: 'App.tsx',
    expectedDigest: mappedB.newDigest, ...mappedB.newCoordinates, hash: mappedB.newHash,
    change: { type: 'text', value: 'Original B' } }]);
  expect(next.success, next.error).toBe(true);
  expect(f.read().match(/>A<\/span>/g)).toHaveLength(2);
  expect(f.read()).toContain('>Original B</span>');
  expect(mappedA.newCoordinates.column).toBe(source.indexOf('<span>A') + 1);
});

test('a structural no-op does not create an empty undo entry', async () => {
  const f = fixture();
  const result = await f.service.execute('already-back', [f.op('<span>A', { type: 'arrange', action: 'back' })]);
  expect(result.success, result.error).toBe(true);
  expect(result.changedFiles).toEqual([]);
  expect(f.history.getState().stack).toHaveLength(0);
});

test('a move can end a transaction that first removes inline offsets, and one undo restores both', async () => {
  const code = "const App = () => <main><section><span style={{ position: 'relative', color: 'red' }}>A</span><span>B</span></section><aside /></main>;";
  const f = fixture(code);
  const result = await f.service.execute('flow', [
    { ...f.op('<span style', { type: 'remove-style', value: ['position'], removeEmptyAttribute: true }), operationId: 'flow:0' },
    { ...f.op('<span style', { type: 'reorder-sibling', siblingId: f.ref('<span>B'), position: 'after' }), operationId: 'flow:1' },
  ]);
  expect(result.success, result.error).toBe(true);
  const updated = f.read();
  expect(updated).not.toContain("position: 'relative'");
  expect(updated).toContain("color: 'red'");
  expect(updated.indexOf('>B</span>')).toBeLessThan(updated.indexOf('>A</span>'));
  expect((await f.service.restoreHistory('undo', f.history, 'undo')).success).toBe(true);
  expect(f.read()).toBe(code);
});

test('a structural action still refuses other edits after it or a second structural action', async () => {
  const f = fixture();
  for (const operations of [
    [f.op('<span>A', { type: 'reorder-sibling', siblingId: f.ref('<span>B'), position: 'after' }), f.op('<span>A', { type: 'append-class', value: 'late' })],
    [f.op('<span>A', { type: 'text', value: 'X' }), f.op('<span>A', { type: 'reorder-sibling', siblingId: f.ref('<span>B'), position: 'after' })],
  ]) {
    const result = await f.service.execute('mixed', operations.map((op, index) => ({ ...op, operationId: `mixed:${index}` })));
    expect(result.success).toBe(false);
    expect(f.read()).toBe(source);
  }
});
