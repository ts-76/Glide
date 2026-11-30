import { afterEach, expect, test } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse } from '@babel/parser';
import * as t from '@babel/types';
import { MutationService, contentDigest } from '../../packages/server/src/mutation-service.js';
import { listWorkspaceObjects } from '../../packages/ast-writer/src/workspace.js';

const styleTarget = { kind: 'tailwind' };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture(source = 'const App = () => <main><section /><aside /></main>; // keep') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glide-workspace-'));
  roots.push(root);
  const file = path.join(root, 'App.tsx');
  fs.writeFileSync(file, source);
  const service = new MutationService(root);
  let id = 0;
  const read = () => fs.readFileSync(file, 'utf8');
  const reference = (tag: string) => {
    const code = read(), offset = code.indexOf(tag);
    if (offset < 0) throw new Error(`Missing fixture target ${tag}`);
    const before = code.slice(0, offset).split('\n');
    return { line: before.length, column: before.at(-1)!.length + 1 };
  };
  const ref = (tag: string) => { const loc = reference(tag); return `App.tsx:${loc.line}:${loc.column}`; };
  const run = (tag: string, change: any) => service.execute(`tx-${++id}`, [{ operationId: 'one', filePath: 'App.tsx',
    expectedDigest: contentDigest(read()), ...reference(tag), change }]);
  return { root, file, service, read, ref, run, objects: () => listWorkspaceObjects(read(), 'App.tsx') };
}

test('creates a source-backed dormant object, edits and moves it, then attaches without losing its identity', async () => {
  const f = fixture();
  let result = await f.run('<section', { type: 'insert', styleTarget, elementType: 'rectangle', width: 160, height: 90,
    detached: true, workspaceId: 'shape-1', x: -220, y: 12 });
  expect(result.success, result.error).toBe(true);
  expect(f.objects()).toMatchObject([{ id: 'shape-1', x: -220, y: 12, width: 160, height: 90, tagName: 'div' }]);
  const beforeEdit = f.objects()[0].source;
  const ast = parse(f.read(), { sourceType: 'module', plugins: ['jsx'] });
  let inactive = false;
  t.traverseFast(ast, node => { if (t.isLogicalExpression(node, { operator: '&&' }) && t.isBooleanLiteral(node.left, { value: false })) inactive = true; });
  expect(inactive).toBe(true);
  result = await f.run('<div', { type: 'style', authoringRepresentation: 'tailwind', value: { backgroundColor: '#ff0000' } });
  expect(result.success, result.error).toBe(true);
  expect(result.selectionRemaps.some(item => item.oldSourceId === beforeEdit)).toBe(true);
  result = await f.run('<div', { type: 'workspace-position', x: -120, y: 24 });
  expect(result.success, result.error).toBe(true);
  expect(f.objects()[0]).toMatchObject({ x: -120, y: 24, styles: { backgroundColor: '#ff0000' } });
  result = await f.run('<div', { type: 'attach', styleTarget, parentId: f.ref('<aside'), x: 15, y: 20 });
  expect(result.success, result.error).toBe(true);
  expect(f.objects()).toEqual([]);
  expect(f.read()).not.toContain('false &&');
  expect(f.read()).not.toContain('data-gl-workspace');
  expect(f.read()).toContain('left-[15px]');
  expect(f.read()).toContain('#ff0000');
  expect(f.read()).toContain('// keep');
});

test('detach and default attach preserve authored bindings, children and unrelated source exactly', async () => {
  const source = "// preserve\nconst App = ({ label, onClick }) => <main><button onClick={onClick} style={{ color: 'red' }}>{label}<b>Bold</b></button><aside /></main>;\n";
  const f = fixture(source);
  const detached = await f.run('<button', { type: 'detach', workspaceId: 'button-1', x: 1200, y: 40 });
  expect(detached.success, detached.error).toBe(true);
  expect(f.objects()[0]).toMatchObject({ id: 'button-1', children: [{ tagName: 'b', text: 'Bold' }] });
  const attached = await f.run('<button', { type: 'attach' });
  expect(attached.success, attached.error).toBe(true);
  const before = parse(source, { sourceType: 'module', plugins: ['jsx'] });
  const after = parse(f.read(), { sourceType: 'module', plugins: ['jsx'] });
  const clean = (value: any) => JSON.parse(JSON.stringify(value, (key, val) => ['start', 'end', 'loc', 'extra', 'tokens'].includes(key) ? undefined : val));
  expect(clean(after)).toEqual(clean(before));
  expect(f.read()).toContain('onClick={onClick}');
  expect(f.read()).toContain('{label}<b>Bold</b>');
  expect(f.read()).toContain('// preserve');
});

test('deleting a detached object removes its whole inactive expression and remaps remaining nodes', async () => {
  const f = fixture('const App = () => <main><span>A</span><span>B</span></main>;');
  expect((await f.run('<span>A', { type: 'detach', workspaceId: 'one', x: -100, y: 0 })).success).toBe(true);
  const source = f.objects()[0].source;
  const deleted = await f.run('<span', { type: 'delete' });
  expect(deleted.success, deleted.error).toBe(true);
  expect(deleted.deletedSourceIds).toContain(source);
  expect(f.read()).not.toContain('false &&');
  expect(f.read()).not.toContain('>A</span>');
  expect(f.read()).toContain('>B</span>');
});

test('newly drawn styled objects can be duplicated and moved', async () => {
  const f = fixture();
  expect((await f.run('<section', { type: 'insert', styleTarget, elementType: 'rectangle', width: 120, height: 90, x: 20, y: 30 })).success).toBe(true);
  const duplicate = await f.run('<div', { type: 'duplicate' });
  expect(duplicate.success, duplicate.error).toBe(true);
  const move = await f.run('<div', { type: 'reparent', parentId: f.ref('<aside') });
  expect(move.success, move.error).toBe(true);
  expect(f.read().match(/w-(?:\[120px\]|30)/g)).toHaveLength(2);
  expect(f.read()).toMatch(/left-(?:\[20px\]|5)/);
});

test('reparenting keeps dynamic bindings in the same scope', async () => {
  const f = fixture('const App = ({ label, onClick }) => <main><section><button onClick={onClick}>{label}</button></section><aside /></main>;');
  const result = await f.run('<button', { type: 'reparent', parentId: f.ref('<aside') });
  expect(result.success, result.error).toBe(true);
  expect(f.read()).toContain('onClick={onClick}>{label}</button>');
});

test('attaching across lexical scopes fails before writing any source', async () => {
  const f = fixture('const A = ({ label }) => <main><span>{label}</span></main>; const B = () => <aside />;');
  expect((await f.run('<span', { type: 'detach', workspaceId: 'one', x: -100, y: 0 })).success).toBe(true);
  const source = f.read();
  const result = await f.run('<span', { type: 'attach', parentId: f.ref('<aside') });
  expect(result.error).toContain('lexical scopes');
  expect(f.read()).toBe(source);
});

test.each([{ x: Number.NaN, y: 2 }, { x: 2 }, { x: 2, y: Infinity }])('rejects invalid canvas coordinates %j without writing', async coordinates => {
  const f = fixture();
  const source = f.read();
  const result = await f.run('<section', { type: 'insert', styleTarget, elementType: 'text', ...coordinates });
  expect(result.success).toBe(false);
  expect(f.read()).toBe(source);
});

test('rejects duplicate workspace identity and moving live nodes with workspace-position', async () => {
  const f = fixture();
  expect((await f.run('<section', { type: 'detach', workspaceId: 'one', x: -100, y: 0 })).success).toBe(true);
  const source = f.read();
  expect((await f.run('<aside', { type: 'detach', workspaceId: 'one', x: -200, y: 0 })).error).toContain('already exists');
  expect((await f.run('<aside', { type: 'workspace-position', x: -200, y: 0 })).error).toContain('detached');
  expect(f.read()).toBe(source);
});

test('drawing in a static container preserves its authored styles and uses parent-relative offsets', async () => {
  const f = fixture('const App = () => <main style={{ position: "relative" }}><section style={{ width: "300px" }} /><aside /></main>;');
  const result = await f.run('<section', { type: 'insert', styleTarget, elementType: 'rectangle', width: 40, height: 30, x: 210, y: 140, parentX: 10, parentY: 20 });
  expect(result.success, result.error).toBe(true);
  expect(f.read()).toContain('<section style={{ width: "300px" }} className="relative">');
  expect(f.read()).toMatch(/absolute left-(?:\[10px\]|2\.5) top-(?:\[20px\]|5)/);
});

test('positioned inserts make both bare and explicitly static parents relative without an inline declaration', async () => {
  const bare = fixture();
  expect((await bare.run('<section', { type: 'insert', styleTarget, elementType: 'frame', x: 50, y: 60, parentX: 5, parentY: 6 })).success).toBe(true);
  expect(bare.read()).toContain('<section className="relative">');
  expect(bare.read()).not.toContain('style=');
  expect(bare.read()).toMatch(/left-(?:\[5px\]|1\.25) top-(?:\[6px\]|1\.5)/);
  const authored = fixture('const App = () => <main><section style={{ position: "static" }} /></main>;');
  expect((await authored.run('<section', { type: 'insert', styleTarget, elementType: 'frame', x: 50, y: 60, parentX: 5, parentY: 6 })).success).toBe(true);
  expect(authored.read()).toContain('<section className="relative">');
  expect(authored.read()).not.toContain('style=');
  expect(authored.read()).toMatch(/left-(?:\[5px\]|1\.25) top-(?:\[6px\]|1\.5)/);
});

test('a container whose style cannot take a position keeps the offsets in the outer containing block', async () => {
  const f = fixture('const App = ({ styles }) => <main><section style={styles} /></main>;');
  const result = await f.run('<section', { type: 'insert', styleTarget, elementType: 'rectangle', x: 210, y: 140, parentX: 10, parentY: 20 });
  expect(result.success, result.error).toBe(true);
  expect(f.read()).toContain('<section style={styles}>');
  expect(f.read()).toMatch(/left-(?:\[210px\]|52\.5) top-(?:\[140px\]|35)/);
});

test('retag renames both ends of an element and keeps its props and children', async () => {
  const f = fixture('const App = () => <main><div className="card" id="intro"><h2>Title</h2><p>Body</p></div><span>Note</span></main>;');
  const result = await f.run('<div', { type: 'retag', tag: 'section' });
  expect(result.success, result.error).toBe(true);
  expect(f.read()).toContain('<section className="card" id="intro"><h2>Title</h2><p>Body</p></section>');
  expect((await f.run('<span', { type: 'retag', tag: 'h2' })).success).toBe(true);
  expect(f.read()).toContain('<h2>Note</h2></main>');
});

test.each([
  ['a text tag around a block', 'const App = () => <main><div><section /></div></main>;', '<div', 'p', '<p> holds only text and inline elements'],
  ['a text tag around a component', 'const App = () => <main><span><Icon /></span></main>;', '<span', 'p', 'the component <Icon>'],
  ['a block inside a paragraph', 'const App = () => <main><p><span>Inline</span></p></main>;', '<span', 'section', 'cannot go inside <p>'],
  ['a heading inside a paragraph fragment', 'const App = () => <p><><span>Inline</span></></p>;', '<span', 'h2', 'cannot go inside <p>'],
  ['a block in a nested fragment', 'const App = () => <div><><span><section /></span></></div>;', '<div', 'p', 'this layer contains <section>'],
  ['unverified dynamic content', 'const App = ({ content }) => <div>{content}</div>;', '<div', 'p', 'cannot verify that the dynamic content'],
  ['a footer nested under another header', 'const App = () => <header><section><div /></section></header>;', '<div', 'footer', 'cannot go inside <header>'],
  ['a figure with a caption', 'const App = () => <figure><img /><figcaption>A photo</figcaption></figure>;', '<figure', 'div', 'to preserve its caption'],
  ['an unsupported element', 'const App = () => <main><ul><li>One</li></ul></main>;', '<ul', 'section', 'Only layout and text elements'],
  ['an unsupported tag', 'const App = () => <main><div /></main>;', '<div', 'button', 'supported tag'],
])('retag refuses %s without writing', async (_name, source, target, tag, message) => {
  const f = fixture(source);
  const result = await f.run(target, { type: 'retag', tag });
  expect(result.success).toBe(false);
  expect(result.error).toContain(message);
  expect(f.read()).toBe(source);
});

test.each(['site.css', 'shape.module.css'])('resolves detached preview styles from the base rule in %s after a CSS-only edit', async sheet => {
  const module = sheet.endsWith('.module.css');
  const f = fixture(`import ${module ? 'shapes from ' : ''}"./${sheet}"; const App = () => <main><section /></main>;`);
  const cssFile = path.join(f.root, sheet);
  fs.writeFileSync(cssFile, '');
  const inserted = await f.run('<section', { type: 'insert', elementType: 'ellipse',
    styleTarget: { kind: 'stylesheet', file: sheet }, detached: true, workspaceId: 'shape', x: 0, y: 0, width: 160, height: 90 });
  expect(inserted.success, inserted.error).toBe(true);
  const objects = () => f.service.workspaceObjects(f.read(), f.file);
  expect(objects(), f.read() + '\n' + fs.readFileSync(cssFile, 'utf8')).toMatchObject([{ width: 160, height: 90, styles: { backgroundColor: '#38bdf8', borderRadius: '50%' } }]);
  const selector = module ? '.div' : '.app-div';
  fs.appendFileSync(cssFile, `\n${selector}:hover { width: 20px; }\n@media (min-width: 1px) { ${selector} { height: 20px; } }`);
  const edited = await f.service.execute('css-colour', [{
    operationId: 'colour', filePath: sheet, line: 1, column: 1, expectedDigest: contentDigest(fs.readFileSync(cssFile, 'utf8')),
    change: { type: 'css-rule', value: { selector, media: null, property: 'background-color', value: '#ff0000' } },
  }]);
  expect(edited.success, edited.error).toBe(true);
  expect(objects()).toMatchObject([{ width: 160, height: 90, styles: { backgroundColor: '#ff0000' } }]);
});

test('reads base Tailwind utility dimensions, colour and rounded-full for a detached preview', () => {
  const f = fixture('const App = () => <main>{false && <div data-gl-workspace-id="shape" data-gl-workspace-x="0" data-gl-workspace-y="0" className="w-[160px] h-[90px] bg-[#38bdf8] rounded-full md:w-[20px] hover:bg-[#ff0000]" />}</main>;');
  expect(f.objects()).toMatchObject([{ width: 160, height: 90, styles: { backgroundColor: '#38bdf8', borderRadius: '9999px' } }]);
});
