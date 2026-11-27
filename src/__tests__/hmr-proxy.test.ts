import { afterEach, expect, test } from 'vitest';
import WebSocket from 'ws';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { IncomingMessage } from 'node:http';
import { createServer, type ViteDevServer } from 'vite';
import { GlideServer, isDevServerUpgrade } from '../../packages/server/src/ws-server.js';
import { connectLocal } from './ws-client.js';

// Vite's HMR client connects to the page's host. Through the preview proxy that
// is Glide's preview origin, so Glide must hand those sockets to the dev server.
let server: GlideServer | undefined;
let vite: ViteDevServer | undefined;
let root: string | undefined;
afterEach(async () => {
  await server?.stop();
  await vite?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
  server = vite = root = undefined;
});

async function startPair() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'glide-hmr-'));
  fs.writeFileSync(path.join(root, 'index.html'), '<html><body></body></html>');
  vite = await createServer({ root, configFile: false, logLevel: 'silent', server: { host: '127.0.0.1', port: 0 } });
  await vite.listen();
  const targetPort = (vite.httpServer!.address() as { port: number }).port;
  server = new GlideServer(0, targetPort, undefined, root);
  await server.start();
  const port = ((server as any).server.address() as { port: number }).port;
  return { port, token: vite.config.webSocketToken };
}

function opened(client: WebSocket): Promise<string> {
  return new Promise(resolve => {
    client.once('open', () => resolve('open'));
    client.once('unexpected-response', (_req, res) => resolve(`refused ${res.statusCode}`));
    client.once('error', () => resolve('error'));
  });
}

test('routes Vite subprotocols and other paths to the dev server, and the editor socket to Glide', () => {
  const upgrade = (url: string, protocol?: string) => ({ url, headers: protocol ? { 'sec-websocket-protocol': protocol } : {} }) as IncomingMessage;
  expect(isDevServerUpgrade(upgrade('/'))).toBe(false);
  expect(isDevServerUpgrade(upgrade('/?session=1'))).toBe(false);
  expect(isDevServerUpgrade(upgrade('/?token=abc', 'vite-hmr'))).toBe(true);
  expect(isDevServerUpgrade(upgrade('/', 'vite-ping'))).toBe(true);
  expect(isDevServerUpgrade(upgrade('/', 'other, vite-hmr'))).toBe(true);
  expect(isDevServerUpgrade(upgrade('/_next/webpack-hmr'))).toBe(true);
});

test('an HMR socket on the preview origin reaches Vite in both directions', async () => {
  const { port, token } = await startPair();
  const client = new WebSocket(`ws://localhost:${port}/?token=${token}`, 'vite-hmr', { origin: `http://localhost:${port}` });
  const first = new Promise<any>(resolve => client.once('message', data => resolve(JSON.parse(String(data)))));
  expect(await opened(client)).toBe('open');
  expect(client.protocol).toBe('vite-hmr');
  expect(await first).toEqual({ type: 'connected' });

  const fromClient = new Promise<unknown>(resolve => vite!.ws.on('glide:test-up', data => resolve(data)));
  client.send(JSON.stringify({ type: 'custom', event: 'glide:test-up', data: { n: 1 } }));
  expect(await fromClient).toEqual({ n: 1 });

  const toClient = new Promise<any>(resolve => client.once('message', data => resolve(JSON.parse(String(data)))));
  vite!.ws.send({ type: 'custom', event: 'glide:test-down', data: { n: 2 } });
  expect(await toClient).toEqual({ type: 'custom', event: 'glide:test-down', data: { n: 2 } });
  client.close();
});

test("Vite's restart ping reaches Vite", async () => {
  const { port } = await startPair();
  const ping = new WebSocket(`ws://localhost:${port}/`, 'vite-ping', { origin: `http://localhost:${port}` });
  expect(await opened(ping)).toBe('open');
  // Vite closes a ping socket as soon as it opens.
  expect(await new Promise<number>(resolve => ping.once('close', resolve))).toBe(1000);
});

test("relays Vite's refusal of a bad token", async () => {
  const { port } = await startPair();
  const client = new WebSocket(`ws://localhost:${port}/?token=wrong`, 'vite-hmr', { origin: `http://localhost:${port}` });
  expect(await opened(client)).toBe('refused 400');
});

test('refuses an HMR socket from an untrusted origin before it reaches the dev server', async () => {
  const { port, token } = await startPair();
  let reached = false;
  vite!.ws.on('connection', () => { reached = true; });
  const client = new WebSocket(`ws://localhost:${port}/?token=${token}`, 'vite-hmr', { origin: 'https://untrusted.example' });
  expect(await opened(client)).toBe('refused 403');
  expect(reached).toBe(false);
});

test('the editor socket still authenticates with Glide while HMR is proxied', async () => {
  const { port } = await startPair();
  const editor = await connectLocal(port);
  const reply = new Promise<any>(resolve => editor.once('message', data => resolve(JSON.parse(String(data)))));
  editor.send(JSON.stringify({ type: 'get-tree', file: 'missing.tsx' }));
  expect((await reply).type).toBe('tree');
  editor.close();
});

test('standalone editor and preview serve only their own surfaces', async () => {
  const { port } = await startPair();
  const editorOrigin = `http://127.0.0.1:${port}`;
  const previewOrigin = `http://localhost:${port}`;
  const redirect = await fetch(previewOrigin, { redirect: 'manual' });
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get('location')).toBe(`${editorOrigin}/`);
  expect(await (await fetch(editorOrigin)).text()).toContain(`${previewOrigin}/__glide_proxy__`);

  for (const path of ['/__glide_proxy__/', '/@vite/client']) {
    expect((await fetch(editorOrigin + path)).status).toBe(404);
    expect((await fetch(previewOrigin + path)).status).toBe(200);
  }
  const previewSocket = new WebSocket(`ws://localhost:${port}`, { origin: previewOrigin });
  expect(await opened(previewSocket)).toBe('refused 403');
  const editorHmr = new WebSocket(`ws://127.0.0.1:${port}`, 'vite-hmr', { origin: editorOrigin });
  expect(await opened(editorHmr)).toBe('refused 403');
});

test('standalone preview preserves SSR attributes and injects the bridge on authored HTML routes', async () => {
  const { port } = await startPair();
  const editorOrigin = `http://127.0.0.1:${port}`;
  const previewOrigin = `http://localhost:${port}`;
  const href = '<a href="/catalog.json">Catalog</a>';
  const form = '<form action="/index.html"><button>Home</button></form>';
  fs.writeFileSync(path.join(root!, 'index.html'), `<html><head></head><body>${href}</body></html>`);
  fs.writeFileSync(path.join(root!, 'details.html'), `<html><head></head><body>${form}</body></html>`);
  fs.writeFileSync(path.join(root!, 'catalog.json'), '{"items":[]}');

  const initial = await fetch(previewOrigin + '/__glide_proxy__/');
  expect(initial.status).toBe(200);
  const initialHtml = await initial.text();
  expect(initialHtml).toContain(href);
  expect(initialHtml).toContain('data-glide-bridge="1"');

  const details = await fetch(previewOrigin + '/details.html');
  expect(details.status).toBe(200);
  const detailsHtml = await details.text();
  expect(detailsHtml).toContain(form);
  expect(detailsHtml).toContain('data-glide-bridge="1"');
  expect((await fetch(editorOrigin + '/details.html')).status).toBe(404);
  expect(await (await fetch(previewOrigin + '/catalog.json')).json()).toEqual({ items: [] });

  const frameHome = await fetch(previewOrigin + '/index.html', {
    headers: { 'Sec-Fetch-Dest': 'iframe' }, redirect: 'manual',
  });
  expect(frameHome.status).toBe(200);
  expect(frameHome.headers.get('vary')).toMatch(/sec-fetch-dest/i);
  expect(await frameHome.text()).toContain(href);
  expect((await fetch(previewOrigin + '/index.html', { redirect: 'manual' })).status).toBe(302);
});

test('stop closes open proxied sockets instead of waiting on them', async () => {
  const { port, token } = await startPair();
  const client = new WebSocket(`ws://localhost:${port}/?token=${token}`, 'vite-hmr', { origin: `http://localhost:${port}` });
  expect(await opened(client)).toBe('open');
  const closed = new Promise<void>(resolve => client.once('close', () => resolve()));
  await server!.stop();
  server = undefined;
  await closed;
});
