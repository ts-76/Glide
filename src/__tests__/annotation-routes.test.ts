import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { createAnnotationRoutes } from '../../packages/server/src/annotation-routes.js';
import { AnnotationStore } from '../../packages/server/src/annotation-store.js';
import { MutationService } from '../../packages/server/src/mutation-service.js';

const editorToken = 'editor-test';
const mcpToken = 'mcp-test';
const uiPath = '/__glide/api/annotations';
const mcpPath = '/__glide/mcp';
const source = 'export const Header = () => <header>Hero</header>;\n';
const disposals: (() => void)[] = [];
afterEach(() => { for (const dispose of disposals.splice(0).reverse()) dispose(); });

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glide-annotation-routes-'));
  disposals.push(() => fs.rmSync(root, { force: true, recursive: true }));
  const filename = path.join(root, 'App.tsx');
  fs.writeFileSync(filename, source);
  const store = new AnnotationStore(root, new MutationService(root));
  let app: ReturnType<typeof createAnnotationRoutes>;
  function restart() {
    app = createAnnotationRoutes({ store, editorToken, mcpToken });
  }
  restart();
  function post(endpoint: string, token: string, body: unknown, headers?: Record<string, string>) {
    return app.request(endpoint, { method: 'POST', body: JSON.stringify(body), headers: {
      'content-type': 'application/json', 'authorization': 'Bearer ' + token,
      'accept': 'application/json, text/event-stream', ...headers,
    } });
  }
  async function rpc(method: string, params: unknown = {}, headers?: Record<string, string>) {
    const response = await post(mcpPath, mcpToken, { jsonrpc: '2.0', id: 1, method, params }, headers);
    const payload = await response.text();
    if (response.headers.get('content-type')?.startsWith('text/event-stream')) {
      return JSON.parse(payload.split('\n').find(line => line.startsWith('data:'))!.slice(5));
    }
    return JSON.parse(payload);
  }
  return {
    store, restart, filename, rpc,
    request: (url: string, init?: RequestInit) => app.request(url, init),
    ui: (input: unknown, token = editorToken) => post(uiPath, token, input),
    tool: (name: string, args: Record<string, unknown>) => rpc('tools/call', { name, arguments: args }),
  };
}

const pin = { url: '/', x: 12, y: 24, viewportWidth: 700, viewportHeight: 600, source: 'App.tsx:1:29' };

test('advertises the annotation tools over authenticated MCP', async () => {
  const f = fixture();
  const initialize = await f.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'glide-test', version: '1.0.0' } });
  expect(initialize.result?.capabilities).toMatchObject({ tools: {} });
  expect(initialize.result?.capabilities.events).toBeUndefined();
  expect(initialize.result?.instructions).toContain('list_annotation_batches');
  const modern = (method: string) => f.rpc(method, { _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  } }, { 'Mcp-Protocol-Version': '2026-07-28', 'Mcp-Method': method });
  const discovery = await modern('server/discover');
  expect(discovery.result?.capabilities).toMatchObject({ tools: {} });
  expect(discovery.result?.capabilities.events).toBeUndefined();
  for (const method of ['events/list', 'events/subscribe', 'events/unsubscribe']) {
    expect((await f.rpc(method)).error?.code).toBe(-32601);
  }
  const tools = await f.rpc('tools/list');
  expect(tools.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
    'list_annotation_batches', 'get_annotation_batch', 'begin_annotation_batch', 'read_annotation_source', 'report_annotation_results',
  ]);
  expect((await f.request(mcpPath)).status).toBe(401);
  expect((await f.request(mcpPath, { headers: { authorization: 'Bearer ' + editorToken } })).status).toBe(401);
  expect((await f.ui({ action: 'create', text: 'Use separate credentials.', anchor: pin }, mcpToken)).status).toBe(401);
  expect((await f.request(uiPath, { headers: { origin: 'http://other.example', authorization: 'Bearer ' + editorToken } })).status)
    .toBe(403);
});

test('queues one explicit batch for MCP pickup and accepts per-note code review results', async () => {
  const f = fixture();
  const drafts = await Promise.all(['Change the title', 'Change the animation'].map(text =>
    f.ui({ action: 'create', text, anchor: pin }).then(response => response.json())));
  expect((await f.tool('list_annotation_batches', {})).result.structuredContent.batches).toEqual([]);
  const ids = drafts.map(response => response.annotation.id as string);
  const { batchId } = await (await f.ui({ action: 'submit', ids })).json();
  f.restart();
  expect((await f.tool('list_annotation_batches', {})).result.structuredContent.batches)
    .toEqual([expect.objectContaining({ batchId, annotationCount: 2 })]);
  expect((await f.tool('get_annotation_batch', { batchId })).result.structuredContent.annotations)
    .toEqual(ids.map(id => expect.objectContaining({ id, status: 'queued' })));
  expect((await (await f.ui({ action: 'submit', ids })).json()).batchId).toBe(batchId);
  expect((await f.tool('begin_annotation_batch', { batchId })).result.structuredContent.annotations[1].status).toBe('running');
  const sourceInfo = (await f.tool('read_annotation_source', { batchId, file: 'App.tsx' })).result.structuredContent;
  expect(sourceInfo.content).toBe(source);
  const changed = source.replace('Hero', 'Welcome');
  const report = await f.tool('report_annotation_results', {
    batchId,
    results: [{ id: ids[0], status: 'done', message: 'Title updated.' },
      { id: ids[1], status: 'needs_review', message: 'Please specify the easing curve.' }],
    changes: [{ file: 'App.tsx', content: changed, expectedDigest: sourceInfo.expectedDigest }],
  });
  expect(report.result.structuredContent.annotations.map((note: { status: string }) => note.status)).toEqual(['done', 'needs_review']);
  expect(fs.readFileSync(f.filename, 'utf8')).toBe(source);
  const review = await (await f.ui({ action: 'review', batchId })).json();
  expect(review.files).toHaveLength(1);
  expect((await f.ui({ action: 'apply', batchId })).status).toBe(200);
  expect(fs.readFileSync(f.filename, 'utf8')).toBe(changed);
  expect((await f.tool('list_annotation_batches', {})).result.structuredContent.batches).toEqual([]);
});

test('scans explicit JSX style attributes and queues only the selected source revision', async () => {
  const f = fixture();
  const root = path.dirname(f.filename);
  const code = [
    'const fake = \'<div style="fake" />\';',
    'export const View = () => <main style={{ color: "red" }}>',
    '  <Widget style={theme.styles} />',
    '  <div style={{}} />',
    '</main>;',
  ].join('\n');
  fs.writeFileSync(f.filename, code);
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules', 'ignored.tsx'), code);
  fs.symlinkSync(f.filename, path.join(root, 'linked.tsx'));
  expect((await f.ui({ action: 'scan-inline' }, mcpToken)).status).toBe(401);
  const { scan } = await (await f.ui({ action: 'scan-inline' })).json();
  expect(scan).toMatchObject({ limited: false, skipped: 0, items: [
    { file: 'App.tsx', line: 2, element: 'main', preview: 'style={{ color: "red" }}' },
    { file: 'App.tsx', line: 3, element: 'Widget', preview: 'style={theme.styles}' },
    { file: 'App.tsx', line: 4, element: 'div', preview: 'style={{}}' },
  ] });
  expect(f.store.list()).toEqual([]);
  const { file, line, column, digest } = scan.items[1];
  const selected = { file, line, column, digest };
  const command = { action: 'submit-inline', batchId: 'feeab37a-d2f0-4a1a-a0ff-a4dcd3cf7ad0',
    items: [selected], viewport: { url: '/', viewportWidth: 800, viewportHeight: 600 } };
  fs.writeFileSync(f.filename, code.replace('theme.styles', 'theme.other'));
  expect((await f.ui(command)).status).toBe(409);
  expect(f.store.list()).toEqual([]);
  fs.writeFileSync(f.filename, code);
  expect((await f.ui({ ...command, items: [selected, { ...selected, column: column + 1 }] })).status).toBe(409);
  expect(f.store.list()).toEqual([]);
  expect((await f.ui(command)).status).toBe(200);
  expect((await f.ui(command)).status).toBe(200);
  const batch = (await f.tool('get_annotation_batch', { batchId: command.batchId })).result.structuredContent;
  expect(batch.annotations).toHaveLength(1);
  expect(batch.annotations[0]).toMatchObject({ status: 'queued',
    anchor: { source: `App.tsx:3:${column}`, kind: 'source', label: '<Widget>' } });
  expect(batch.annotations[0].text).toContain('style={theme.styles}');
  expect(f.store.list()).toHaveLength(1);
  expect(fs.readFileSync(f.filename, 'utf8')).toBe(code);
});
