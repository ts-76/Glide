import { createHmac } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createAnnotationRoutes } from '../../packages/server/src/annotation-routes.js';
import { sendAnnotationWebhook, type SendAnnotationWebhook } from '../../packages/server/src/annotation-events.js';
import { AnnotationStore } from '../../packages/server/src/annotation-store.js';
import { MutationService } from '../../packages/server/src/mutation-service.js';

const editorToken = 'editor-test';
const mcpToken = 'mcp-test';
const key = Buffer.alloc(32, 5);
const secret = 'whsec_' + key.toString('base64');
const callbackUrl = 'https://events.example.com/callback';
const uiPath = '/__glide/api/annotations';
const mcpPath = '/__glide/mcp';
const eventName = 'annotation_batch.submitted';
const source = 'export const Header = () => <header>Hero</header>;\n';
const disposals: (() => void)[] = [];
afterEach(() => { for (const dispose of disposals.splice(0).reverse()) dispose(); });

function fixture(sendWebhook?: SendAnnotationWebhook) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glide-annotation-routes-'));
  disposals.push(() => fs.rmSync(root, { force: true, recursive: true }));
  const filename = path.join(root, 'App.tsx');
  fs.writeFileSync(filename, source);
  const store = new AnnotationStore(root, new MutationService(root));
  let app: ReturnType<typeof createAnnotationRoutes>;
  function restart() {
    app?.close();
    app = createAnnotationRoutes({ store, editorToken, mcpToken, sendWebhook,
      subscriptionsPath: path.join(root, 'subscriptions.json') });
  }
  restart();
  disposals.push(() => app.close());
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
    subscriptionsPath: path.join(root, 'subscriptions.json'),
    request: (url: string, init?: RequestInit) => app.request(url, init),
    ui: (input: unknown, token = editorToken) => post(uiPath, token, input),
    tool: (name: string, args: Record<string, unknown>) => rpc('tools/call', { name, arguments: args }),
  };
}

function signedReceiver(messages: Record<string, unknown>[], failFirst = false): SendAnnotationWebhook {
  return async (url, body, headers) => {
    expect(url.href).toBe(callbackUrl);
    const signature = createHmac('sha256', key)
      .update([headers['webhook-id'], headers['webhook-timestamp'], body].join('.')).digest('base64');
    expect(headers['webhook-signature']).toBe('v1,' + signature);
    expect(headers['x-mcp-subscription-id']).toMatch(/^sub_/);
    const message = JSON.parse(body);
    if (message.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: message.challenge }) };
    messages.push(message);
    expect(headers['webhook-id']).toBe(message.eventId);
    return { status: failFirst && messages.length === 1 ? 503 : 204, body: '' };
  };
}

const pin = { url: '/', x: 12, y: 24, viewportWidth: 700, viewportHeight: 600, source: 'App.tsx:1:29' };
function subscribe(f: ReturnType<typeof fixture>, url = callbackUrl) {
  return f.rpc('events/subscribe', { name: eventName, delivery: { mode: 'webhook', url, secret } });
}

test('uses the official MCP transport and advertises its annotation event', async () => {
  const f = fixture();
  const initialize = await f.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'glide-test', version: '1.0.0' } });
  expect(initialize.result?.capabilities).toMatchObject({ events: {}, tools: {} });
  const modern = (method: string) => f.rpc(method, { _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  } }, { 'Mcp-Protocol-Version': '2026-07-28', 'Mcp-Method': method });
  expect((await modern('server/discover')).result?.capabilities).toMatchObject({ events: {}, tools: {} });
  expect((await modern('events/list')).result?.events).toMatchObject([{ name: eventName }]);
  const catalog = await f.rpc('events/list');
  expect(catalog.result.events).toMatchObject([{ name: eventName, delivery: ['webhook'] }]);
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

test('sends a single explicit batch, retries the same event, and accepts per-note code review results', async () => {
  const messages: Record<string, unknown>[] = [];
  const f = fixture(signedReceiver(messages, true));
  const subscription = await subscribe(f);
  expect(subscription.result).toMatchObject({ cursor: null, truncated: false, id: expect.stringMatching(/^sub_/) });
  expect((await subscribe(f)).result.id).toBe(subscription.result.id);
  const drafts = await Promise.all(['Change the title', 'Change the animation'].map(text =>
    f.ui({ action: 'create', text, anchor: pin }).then(response => response.json())));
  expect(messages).toHaveLength(0);
  const ids = drafts.map(response => response.annotation.id as string);
  const { batchId } = await (await f.ui({ action: 'submit', ids })).json();
  await vi.waitFor(() => expect(messages).toHaveLength(1), { timeout: 3000 });
  f.restart();
  await vi.waitFor(() => expect(messages).toHaveLength(2), { timeout: 3000 });
  expect(messages[0]).toEqual(messages[1]);
  expect(messages[0].data).toEqual({ batchId, projectId: f.store.projectId });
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
  expect(messages).toHaveLength(2);
  expect((await f.rpc('events/unsubscribe', { name: eventName, delivery: { mode: 'webhook', url: callbackUrl } })).result).toEqual({});
});

test('rejects loopback callbacks without making a connection', async () => {
  const f = fixture();
  expect((await subscribe(f, 'https://127.0.0.1/')).error).toMatchObject({ code: -32015, data: { reason: 'invalid_url' } });
  await expect(sendAnnotationWebhook(new URL('https://[::1]/'), '{}', {})).rejects.toMatchObject({ reason: 'invalid_url' });
});

test('leaves annotations and MCP tools available when webhook storage is corrupt', async () => {
  const f = fixture();
  fs.writeFileSync(f.subscriptionsPath, '{ interrupted');
  f.restart();
  expect((await f.rpc('tools/list')).result.tools).toHaveLength(5);
  expect((await f.rpc('events/list')).result.events).toEqual([]);
  expect((await subscribe(f)).error.data.reason).toBe('storage_unavailable');
  const created = await f.ui({ action: 'create', text: 'Keep the source text.', anchor: pin });
  expect(created.status).toBe(200);
  expect(fs.readFileSync(f.subscriptionsPath, 'utf8')).toBe('{ interrupted');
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
