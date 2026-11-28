import vm from 'node:vm';
import { parse } from '@babel/parser';
import { afterEach, expect, test } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildBridgeScript, glideSourceStamping } from '../../packages/vite-plugin/src/index.js';
import { DEFAULT_CONFIG } from '../../packages/core/src/index.js';
import { closeTestProjects, request, startTestProject } from './server-fixture.js';

afterEach(closeTestProjects);

/** Function declarations from a served script, by name. */
function functions(script: string, names: string[]): string {
  const ast = parse(script);
  const found: string[] = [];
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'FunctionDeclaration' && names.includes(node.id?.name)) found.push(script.slice(node.start, node.end));
    for (const value of Object.values(node)) Array.isArray(value) ? value.forEach(walk) : walk(value);
  };
  walk(ast);
  expect(found).toHaveLength(names.length);
  return found.join('\n');
}

test('with a production build of React, the bridge reports the components whose root is the selection', () => {
  const script = buildBridgeScript(DEFAULT_CONFIG.sourceAttribute, DEFAULT_CONFIG.hoverAttribute,
    DEFAULT_CONFIG.selectedAttribute, DEFAULT_CONFIG.snapThresholdPx);
  const context = vm.createContext({});
  vm.runInContext(functions(script, ['glideComponentName', 'glideRootElement', 'glideOwners']), context);
  // <Page><div><IconButton id="c" /></div></Page>, where IconButton renders <Button size="lg"> and Button a <button>.
  const el: any = {};
  const host: any = { type: 'button', stateNode: el, memoizedProps: {} };
  const button: any = { type: function Button() {}, child: host,
    memoizedProps: { size: 'lg', id: 'c', onClick() {}, 'data-gl-source': 'src/Button.tsx:6:10' } };
  const memo: any = { type: { type: button.type }, child: button, memoizedProps: button.memoizedProps };
  const icon: any = { type: { render: function IconButton() {} }, child: memo,
    memoizedProps: { id: 'c', 'data-gl-source': 'src/main.tsx:8:7' } };
  const wrapper: any = { type: 'div', stateNode: {}, memoizedProps: {} };
  const page: any = { type: function Page() {}, child: wrapper, memoizedProps: { 'data-gl-source': 'src/main.tsx:12:1' } };
  host.return = memo; memo.return = button; button.return = icon; icon.return = wrapper; wrapper.return = page;
  el.__reactFiber$abc = host;
  // A memo wrapper repeats its child's props; the repeated usage is reported once.
  expect(JSON.parse(JSON.stringify(vm.runInContext('glideOwners', context)(el)))).toEqual([
    { name: 'Button', source: 'src/Button.tsx:6:10', props: { size: 'lg', id: 'c' }, root: true },
    { name: 'IconButton', source: 'src/main.tsx:8:7', props: { id: 'c' }, root: true },
  ]);
  expect(vm.runInContext('glideOwners', context)({})).toEqual([]);
});

test('with a development build, the bridge reports the component that holds an inner element', () => {
  const script = buildBridgeScript(DEFAULT_CONFIG.sourceAttribute, DEFAULT_CONFIG.hoverAttribute,
    DEFAULT_CONFIG.selectedAttribute, DEFAULT_CONFIG.snapThresholdPx);
  const context = vm.createContext({});
  vm.runInContext(functions(script, ['glideComponentName', 'glideRootElement', 'glideOwners']), context);
  const owners = (el: any) => JSON.parse(JSON.stringify(vm.runInContext('glideOwners', context)(el)));
  // Page renders <Panel><em /></Panel>; Panel renders <Field />; Field renders <label><input /></label>.
  const label: any = {}, input: any = {}, em: any = {};
  const labelHost: any = { type: 'label', stateNode: label };
  const page: any = { type: function Page() {}, child: { type: 'main', stateNode: {} }, _debugOwner: null,
    memoizedProps: { 'data-gl-source': 'src/main.tsx:4:3' } };
  const panel: any = { type: function Panel() {}, _debugOwner: page, memoizedProps: { 'data-gl-source': 'src/Page.tsx:7:5' } };
  const field: any = { type: function Field() {}, child: labelHost, _debugOwner: panel,
    memoizedProps: { label: 'Name', 'data-gl-source': 'src/Panel.tsx:3:10' } };
  panel.child = field;
  input.__reactFiber$abc = { type: 'input', stateNode: input, return: labelHost, _debugOwner: field };
  // Panel has the same root as Field, so a className can reach the input through it. Page has another root.
  expect(owners(input)).toEqual([
    { name: 'Field', source: 'src/Panel.tsx:3:10', props: { label: 'Name' }, root: false },
    { name: 'Panel', source: 'src/Page.tsx:7:5', props: {}, root: false },
  ]);
  label.__reactFiber$abc = { ...labelHost, return: field, _debugOwner: field };
  expect(owners(label).map((owner: any) => [owner.name, owner.root])).toEqual([['Field', true], ['Panel', true]]);
  // An element that Page passes to Panel as a child is in Page's definition, not in Panel's.
  em.__reactFiber$abc = { type: 'em', stateNode: em, return: field, _debugOwner: page };
  expect(owners(em)).toEqual([{ name: 'Page', source: 'src/main.tsx:4:3', props: {}, root: false }]);
  // A component that library code created has no usage in source.
  delete field.memoizedProps['data-gl-source'];
  expect(owners(input)).toEqual([]);
});

test('the page gets the bridge script verbatim, even where it contains replacement patterns', () => {
  const plugin: any = glideSourceStamping();
  plugin.configResolved({ command: 'serve', root: os.tmpdir() });
  const page = '<html><head><title>App</title></head><body>x</body></html>';
  const html: string = plugin.transformIndexHtml.handler(page);
  const script = html.match(/<head><script>([\s\S]*?)<\/script>/)![1];
  expect(script).toMatch(/["']__reactFiber\$["']/);
  expect(() => new vm.Script(script)).not.toThrow();
  expect(html.endsWith('<title>App</title></head><body>x</body></html>')).toBe(true);
  expect(html.split('<title>').length).toBe(2);
});
test('JSX is stamped with the configured source attribute, which the bridge reads', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glide-attr-'));
  try {
    fs.writeFileSync(path.join(root, 'glide.config.json'), JSON.stringify({ sourceAttribute: 'data-src' }));
    const plugin: any = glideSourceStamping();
    plugin.configResolved({ command: 'serve', root });
    // The plugin loads glide.config.json asynchronously and then rebuilds the bridge.
    for (let attempt = 0; attempt < 200 && !plugin.transformIndexHtml.handler('<head></head>').includes("props['data-src']"); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const stamped = plugin.transform.handler('export const App = () => <Button size="lg" />;', path.join(root, 'App.tsx')).code;
    expect(stamped).toMatch(/<Button size="lg" data-src="[^"]+App\.tsx:1:26" \/>/);
    expect(stamped).not.toContain('data-gl-source');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test('the server reports className forwarding, active variants and digests across files', async () => {
  const button = `import { cva } from "class-variance-authority"
const buttonVariants = cva("rounded", { variants: { size: { sm: "h-8", lg: "h-10" } }, defaultVariants: { size: "sm" } })
export function Button({ className, size, ...props }: any) {
  return <button className={buttonVariants({ size, className })} {...props} />
}
export function Hero() {
  return <section className="p-8" />
}
`;
  const project = await startTestProject('import { Button, Hero } from "./Button";\nexport const App = () => <main><Button size="lg" /><Hero /></main>;\n');
  project.write('Button.tsx', button);
  const client = await project.connect();
  const level = (file: string, marker: string, extra = {}) => {
    const code = project.read(file);
    const before = code.slice(0, code.indexOf(marker)).split('\n');
    return { file, line: before.length, column: before[before.length - 1].length + 1, ...extra };
  };
  const reply = await request(client, { type: 'inspect-scopes', requestId: 7, levels: [
    level('Button.tsx', '<button'), level('App.tsx', '<Button', { name: 'Button', props: { size: 'lg' } })] }, 'edit-scopes');
  expect(reply).toMatchObject({ requestId: 7, success: true, forwards: [true],
    variants: [{ group: 'size', option: 'lg', definition: 'buttonVariants', shared: false }] });
  expect(reply.files.map((file: any) => file.file)).toEqual(['Button.tsx', 'App.tsx']);
  const hero = await request(client, { type: 'inspect-scopes', requestId: 8, levels: [
    level('Button.tsx', '<section'), level('App.tsx', '<Hero', { name: 'Hero', props: {} })] }, 'edit-scopes');
  expect(hero).toMatchObject({ success: true, forwards: [false], variants: [] });
  const outside = await request(client, { type: 'inspect-scopes', requestId: 9, levels: [
    { file: '../outside.tsx', line: 1, column: 1 }, level('App.tsx', '<Hero', { name: 'Hero' })] }, 'edit-scopes');
  expect(outside.success).toBe(false);
});
