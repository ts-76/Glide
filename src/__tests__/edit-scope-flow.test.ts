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

test('the page gets the bridge script verbatim, even where it contains replacement patterns', () => {
  const plugin: any = glideSourceStamping();
  plugin.configResolved({ command: 'serve', root: os.tmpdir() });
  const page = '<html><head><title>App</title></head><body>x</body></html>';
  const html: string = plugin.transformIndexHtml.handler(page);
  const script = html.match(/<head><script>([\s\S]*?)<\/script>/)![1];
  const { sourceAttribute, hoverAttribute, selectedAttribute, snapThresholdPx } = DEFAULT_CONFIG;
  expect(script).toBe(buildBridgeScript(sourceAttribute, hoverAttribute, selectedAttribute, snapThresholdPx));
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
