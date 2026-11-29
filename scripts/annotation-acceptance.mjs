import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as createPortReservation } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { GlideServer } from '../dist/index.js';
import { glideSourceStamping } from '../dist/vite-plugin.js';

const root = await realpath(await mkdtemp(join(tmpdir(), 'glide-annotation-')));
const token = randomBytes(24).toString('hex');
const previousToken = process.env.GLIDE_MCP_TOKEN;
const previousStateDir = process.env.GLIDE_ANNOTATION_STATE_DIR;
process.env.GLIDE_MCP_TOKEN = token;
process.env.GLIDE_ANNOTATION_STATE_DIR = join(root, '.annotation-state');
const filename = join(root, 'App.tsx');
const original = `function h(tag, attributes, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes || {})) element.setAttribute(name, value);
  element.append(...children);
  return element;
}

document.body.append(<h1>Fixture heading</h1>);
document.body.append(<p style="color: red">First style</p>);
document.body.append(<p style="color: blue">Second style</p>);
`;
const replacement = original.replace('Fixture heading', 'Updated heading');
let vite;
let glide;
let browser;

async function reservePort() {
  const reservation = createPortReservation();
  await new Promise((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = reservation.address();
  await new Promise(resolve => reservation.close(resolve));
  return port;
}

try {
  await writeFile(join(root, 'index.html'), '<!doctype html><html><head></head><body><script type="module" src="/App.tsx"></script></body></html>');
  await writeFile(filename, original);
  vite = await createViteServer({
    root, configFile: false, esbuild: { jsxFactory: 'h' },
    plugins: [glideSourceStamping({ editor: false })],
    server: { host: '127.0.0.1', port: 0, watch: { usePolling: true } },
  });
  await vite.listen();
  const port = await reservePort();
  glide = new GlideServer(port, vite.httpServer.address().port, undefined, root);
  await glide.start();
  const origin = `http://127.0.0.1:${port}`;

  async function rpc(method, params = {}) {
    const response = await fetch(origin + '/__glide/mcp', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    assert.ok(response.ok, `MCP returned HTTP ${response.status}`);
    const body = await response.text();
    const message = JSON.parse(response.headers.get('content-type')?.startsWith('text/event-stream')
      ? body.split('\n').find(line => line.startsWith('data:'))?.slice(5)
      : body);
    assert.equal(message.error, undefined, JSON.stringify(message.error));
    assert.ok(!message.result?.isError, JSON.stringify(message.result));
    return message.result;
  }

  async function tool(name, args) {
    return (await rpc('tools/call', { name, arguments: args })).structuredContent;
  }

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 950 } });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(origin);
  const frame = page.frameLocator('iframe[title="App preview"]');
  const heading = frame.getByRole('heading', { name: 'Fixture heading' });
  await heading.waitFor();
  await page.getByRole('tab', { name: 'Annotations', exact: true }).click();
  await page.getByRole('button', { name: 'Add pin', exact: true }).click();
  await page.getByRole('button', { name: 'Place annotation on canvas', exact: true })
    .click({ position: { x: 90, y: 120 } });
  await page.getByRole('textbox', { name: /^Annotation/ }).fill('Could this section animate in?');
  await page.getByRole('button', { name: 'Add annotation', exact: true }).click();
  await page.getByRole('button', { name: 'Annotation 1, Draft', exact: true }).waitFor();

  // The switch preserves properties and lets an existing element selection anchor the next draft.
  await page.getByRole('tab', { name: 'Properties', exact: true }).click();
  await heading.click();
  await page.getByRole('tab', { name: 'Annotations', exact: true }).click();
  await page.getByRole('button', { name: 'Annotate layer', exact: true }).click();
  await page.getByRole('textbox', { name: /^Annotation/ }).fill('Replace this heading.');
  await page.getByRole('button', { name: 'Add annotation', exact: true }).click();
  await page.getByRole('button', { name: 'Annotation 2, Draft', exact: true }).waitFor();

  const hello = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'glide-annotation-acceptance', version: '1.0.0' } });
  assert.equal(hello.capabilities.events, undefined);
  assert.equal((await tool('list_annotation_batches', {})).batches.length, 0);
  // One click records the selection as a batch and copies the prompt that names it.
  await page.getByRole('button', { name: 'Copy agent prompt (2)', exact: true }).click();
  await page.getByRole('button', { name: 'Annotation 2, Queued', exact: true }).waitFor();
  await page.getByRole('status').filter({ hasText: 'Prompt copied.' }).waitFor();
  const { batches } = await tool('list_annotation_batches', {});
  assert.equal(batches.length, 1);
  assert.equal(batches[0].annotationCount, 2);
  const { batchId } = batches[0];
  assert.ok((await page.evaluate(() => navigator.clipboard.readText())).includes(batchId));
  const { annotations } = await tool('get_annotation_batch', { batchId });
  assert.deepEqual(annotations.map(note => note.text), ['Could this section animate in?', 'Replace this heading.']);
  assert.equal(annotations[0].anchor.url, '/');
  assert.match(annotations[1].anchor.source, /^App\.tsx:\d+:\d+/);

  await tool('begin_annotation_batch', { batchId });
  await page.getByRole('button', { name: 'Annotation 2, In progress', exact: true }).waitFor();
  const source = await tool('read_annotation_source', { batchId, file: 'App.tsx' });
  assert.equal(source.content, original);
  await tool('report_annotation_results', {
    batchId,
    changes: [{ file: 'App.tsx', content: replacement, expectedDigest: source.expectedDigest }],
    results: [
      { id: annotations[0].id, status: 'needs_review', message: 'Which easing should this use?' },
      { id: annotations[1].id, status: 'done', message: 'Updated the heading.' },
    ],
  });
  await page.getByRole('button', { name: 'Annotation 2, Done', exact: true }).waitFor();
  const blockedNote = page.getByRole('article').filter({ hasText: 'Which easing should this use?' });
  await blockedNote.getByRole('button', { name: 'Create follow-up', exact: true }).click();
  assert.equal(await page.getByRole('textbox', { name: /^Annotation/ }).inputValue(), 'Could this section animate in?');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Review changes', exact: true }).click();
  const review = page.getByRole('dialog', { name: 'Annotation changes' });
  await review.getByText(/Updated heading/).waitFor();
  assert.equal(await readFile(filename, 'utf8'), original);
  await review.getByRole('button', { name: 'Apply changes', exact: true }).click();
  await frame.getByRole('heading', { name: 'Updated heading' }).waitFor();
  await page.getByRole('button', { name: 'Annotation 2, Applied', exact: true }).waitFor();
  assert.equal(await readFile(filename, 'utf8'), replacement);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await heading.waitFor();
  assert.equal(await readFile(filename, 'utf8'), original);

  await page.getByRole('button', { name: 'Find inline styles…', exact: true }).click();
  const inline = page.getByRole('dialog', { name: 'Inline styles', exact: true });
  const rows = inline.getByRole('group', { name: 'Inline style locations' }).locator('label');
  const first = rows.filter({ hasText: 'style="color: red"' }).getByRole('checkbox');
  const second = rows.filter({ hasText: 'style="color: blue"' }).getByRole('checkbox');
  await first.waitFor();
  assert.equal(await rows.count(), 2);
  assert.ok(await inline.getByRole('button', { name: 'Copy agent prompt (0)', exact: true }).isDisabled());
  const selectAll = inline.getByRole('button', { name: 'Select all', exact: true });
  const clearSelection = inline.getByRole('button', { name: 'Clear selection', exact: true });
  await selectAll.click();
  assert.ok(await first.isChecked() && await second.isChecked());
  assert.ok(await inline.getByRole('button', { name: 'Copy agent prompt (2)', exact: true }).isEnabled());
  await clearSelection.click();
  assert.ok(!(await first.isChecked()) && !(await second.isChecked()));
  await selectAll.click();
  await second.uncheck();
  assert.ok(!(await second.isChecked()));
  assert.equal((await tool('list_annotation_batches', {})).batches.length, 0);
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await inline.getByRole('button', { name: 'Copy agent prompt (1)', exact: true }).click();
  await inline.waitFor({ state: 'hidden' });
  const [inlineBatch] = (await tool('list_annotation_batches', {})).batches;
  assert.equal(inlineBatch.annotationCount, 1);
  await page.getByRole('status').filter({ hasText: 'Prompt copied.' }).waitFor();
  let agentPrompt = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(agentPrompt.includes(inlineBatch.batchId));
  assert.match(agentPrompt, /return proposed changes to Glide for my review/);
  // The waiting request can be copied again, for example after the clipboard changed.
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await page.getByRole('button', { name: 'Copy again', exact: true }).click();
  await page.waitForFunction(() => navigator.clipboard.readText().then(text => text.length > 0));
  agentPrompt = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(agentPrompt.includes(inlineBatch.batchId));
  const { annotations: [style] } = await tool('get_annotation_batch', { batchId: inlineBatch.batchId });
  assert.equal(style.anchor.kind, 'source');
  assert.match(style.anchor.source, /^App\.tsx:\d+:\d+$/);
  assert.match(style.text, /style="color: red"/);
  assert.doesNotMatch(style.text, /color: blue/);
  assert.equal(await readFile(filename, 'utf8'), original);
  await page.getByRole('article').filter({ hasText: 'style="color: red"' }).getByText('Queued', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Annotation 3, Queued', exact: true }).count(), 0);
  const inlineSource = await tool('read_annotation_source', { batchId: inlineBatch.batchId, file: 'App.tsx' });
  await tool('report_annotation_results', {
    batchId: inlineBatch.batchId,
    changes: [{ file: 'App.tsx', content: original.replace(' style="color: red"', ''),
      expectedDigest: inlineSource.expectedDigest }],
    results: [{ id: style.id, status: 'done', message: 'Removed the selected inline style.' }],
  });
  await page.getByRole('article').filter({ hasText: 'Removed the selected inline style.' })
    .getByRole('button', { name: 'Review changes', exact: true }).click();
  await review.getByLabel('Diff for App.tsx', { exact: true }).waitFor();
  await review.getByRole('button', { name: 'Close', exact: true }).click();
  assert.equal(await readFile(filename, 'utf8'), original);
  await writeFile(join(root, 'Additional.tsx'), `export const extra = <>${'<div style="display: none" />\n'.repeat(99)}</>;`);
  await page.getByRole('button', { name: 'Find inline styles…', exact: true }).click();
  await selectAll.click();
  assert.equal(await rows.getByRole('checkbox', { checked: true }).count(), 101);
  await inline.getByRole('status').filter({ hasText: 'Select up to 100 locations per request.' }).waitFor();
  assert.ok(await inline.getByRole('button', { name: 'Copy agent prompt (101)', exact: true }).isDisabled());
  await rows.getByRole('checkbox', { checked: true }).first().uncheck();
  assert.ok(await inline.getByRole('button', { name: 'Copy agent prompt (100)', exact: true }).isEnabled());
  await inline.getByRole('button', { name: 'Close', exact: true }).click();
  console.log('PASS: select all, clear selection, and respect the send limit');
  console.log('PASS: JSX style list, opt-in selection, selected locations via MCP, and proposal review');
  assert.deepEqual(pageErrors, []);
  console.log('PASS: annotations, explicit MCP batch, independent outcomes, diff review, apply, and source undo');
} finally {
  if (previousToken === undefined) delete process.env.GLIDE_MCP_TOKEN;
  else process.env.GLIDE_MCP_TOKEN = previousToken;
  if (previousStateDir === undefined) delete process.env.GLIDE_ANNOTATION_STATE_DIR;
  else process.env.GLIDE_ANNOTATION_STATE_DIR = previousStateDir;
  await browser?.close();
  await glide?.stop();
  await vite?.close();
  await rm(root, { recursive: true, force: true });
}
