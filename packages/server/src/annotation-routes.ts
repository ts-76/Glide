import { createHash, timingSafeEqual } from 'node:crypto';
import { createMcpHandler, McpServer, ProtocolError, type ServerCapabilities } from '@modelcontextprotocol/server';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { batchEvent, CallbackError, createAnnotationEvents, type SendAnnotationWebhook } from './annotation-events.js';
import type { AnnotationBatch, AnnotationStore } from './annotation-store.js';

const editorPath = '/__glide/api/annotations';
const mcpPath = '/__glide/mcp';
const id = z.uuid();
const text = z.string().trim().min(1).max(4000);
const file = z.string().min(1).max(2048);
const batchId = z.object({ batchId: id }).strict();
const viewport = z.strictObject({
  url: z.string().min(1).max(2048),
  viewportWidth: z.number(),
  viewportHeight: z.number(),
});
const anchor = viewport.extend({
  x: z.number(),
  y: z.number(),
  source: z.string().max(2180).optional(),
  label: z.string().max(200).optional(),
  kind: z.literal('source').optional(),
});
const inlineStyle = z.strictObject({
  file,
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});
const action = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('create'), text, anchor }),
  z.strictObject({ action: z.literal('edit'), id, text }),
  z.strictObject({ action: z.literal('delete'), id }),
  z.strictObject({ action: z.literal('submit'), ids: z.array(id).min(1).max(100) }),
  z.strictObject({ action: z.literal('scan-inline') }),
  z.strictObject({ action: z.literal('submit-inline'), batchId: id, items: z.array(inlineStyle).min(1).max(100), viewport }),
  z.strictObject({ action: z.literal('review'), batchId: id }),
  z.strictObject({ action: z.literal('apply'), batchId: id }),
]);
const result = z.strictObject({ id, status: z.enum(['done', 'needs_review']), message: text });
const change = z.strictObject({
  file,
  expectedDigest: z.string().regex(/^[0-9a-f]{64}$/),
  content: z.string().max(512 * 1024),
});

const digest = (value: string) => createHash('sha256').update(value).digest();
const authorized = (authorization: string | undefined, expected: Buffer) =>
  !!authorization?.startsWith('Bearer ') && timingSafeEqual(digest(authorization.slice(7)), expected);

const toolResult = (value: Record<string, unknown>) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  structuredContent: value,
});

function batchSummary(batch: AnnotationBatch) {
  return {
    batchId: batch.id,
    createdAt: batch.createdAt,
    annotations: batch.annotations,
    proposedFiles: batch.changes?.map(change => change.file) ?? [],
  };
}

export function createAnnotationRoutes(options: {
  store: AnnotationStore;
  editorToken: string;
  mcpToken: string;
  editorOrigin?: string;
  subscriptionsPath: string;
  sendWebhook?: SendAnnotationWebhook;
}) {
  const { store } = options;
  const app = new Hono();
  const editorKey = digest(options.editorToken);
  const mcpKey = digest(options.mcpToken);
  let events: ReturnType<typeof createAnnotationEvents> | undefined;
  try {
    events = createAnnotationEvents({ file: options.subscriptionsPath, token: options.mcpToken,
      projectId: store.projectId, send: options.sendWebhook });
  } catch {
    console.error('[Glide] Annotation event storage could not be opened. MCP webhook delivery is unavailable.');
  }

  function publishBatch(batch: AnnotationBatch) {
    try { events?.publish(batch); }
    catch { console.error('[Glide] Could not write the annotation event outbox. The batch remains available through MCP.'); }
  }
  try { for (const batch of store.pendingBatches()) publishBatch(batch); }
  catch { console.error('[Glide] Could not read pending annotations at startup.'); }

  app.use('*', async (c, next) => {
    const isEditor = c.req.path === editorPath;
    const origin = c.req.header('Origin');
    const endpointOrigin = isEditor && options.editorOrigin ? options.editorOrigin : new URL(c.req.url).origin;
    if (origin && origin !== endpointOrigin) return c.json({ error: 'Origin is not allowed.' }, 403);
    if (!authorized(c.req.header('Authorization'), isEditor ? editorKey : mcpKey)) {
      return c.json({ error: 'Authentication required.' }, 401, { 'WWW-Authenticate': 'Bearer' });
    }
    await next();
    c.header('Cache-Control', 'no-store');
  });

  app.get(editorPath, c => c.json({ annotations: store.list() }));
  app.post(editorPath, bodyLimit({
    maxSize: 64 * 1024,
    onError: c => c.json({ error: 'Annotation request is too large.' }, 413),
  }), async c => {
    const input = action.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: 'Invalid annotation request.' }, 400);
    try {
      const command = input.data;
      switch (command.action) {
        case 'create': {
          const annotation = store.create(command.text, command.anchor);
          return c.json({ annotations: store.list(), annotation });
        }
        case 'edit': store.edit(command.id, command.text); break;
        case 'delete': store.remove(command.id); break;
        case 'submit': {
          const submitted = store.submit(command.ids);
          publishBatch(store.getBatch(submitted.batchId));
          return c.json({ annotations: store.list(), ...submitted });
        }
        case 'scan-inline': return c.json({ annotations: store.list(), scan: store.scanInlineStyles() });
        case 'submit-inline': {
          const submitted = store.submitInlineStyles(command.batchId, command.items, command.viewport);
          publishBatch(store.getBatch(submitted.batchId));
          return c.json({ annotations: store.list(), ...submitted });
        }
        case 'review': return c.json({ annotations: store.list(), files: await store.review(command.batchId) });
        case 'apply': await store.apply(command.batchId); break;
      }
      return c.json({ annotations: store.list() });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'The annotation request failed.' }, 409);
    }
  });

  const filters = z.strictObject({ projectId: z.literal(store.projectId).optional() }).default({});
  const webhook = z.strictObject({ mode: z.literal('webhook'), url: z.string().max(2048) });
  const subscription = z.strictObject({
    name: z.literal(batchEvent),
    arguments: filters,
    delivery: webhook.extend({ secret: z.string().max(128) }),
    ttlMs: z.number().int().positive().nullable().optional(),
    cursor: z.null().optional(),
  });
  const unsubscription = z.strictObject({ name: z.literal(batchEvent), arguments: filters, delivery: webhook });
  const capabilities: ServerCapabilities & { events?: Record<string, never> } = events ? { events: {} } : {};
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  const mcp = createMcpHandler(() => {
    const server = new McpServer({ name: 'glide-annotations', version: '1.0.0' }, { capabilities });
    server.registerTool('list_annotation_batches', {
      description: 'List annotation batches waiting for work in the connected Glide project.',
      inputSchema: z.object({}), annotations: readOnly,
    }, () => toolResult({ projectId: store.projectId, batches: store.pendingBatches().slice(0, 100).map(batch => ({
      batchId: batch.id, createdAt: batch.createdAt, annotationCount: batch.annotations.length,
    })) }));
    server.registerTool('get_annotation_batch', {
      description: 'Read the comments, canvas anchors, and statuses in a submitted annotation batch.',
      inputSchema: batchId, annotations: readOnly,
    }, ({ batchId }) => toolResult(batchSummary(store.getBatch(batchId))));
    server.registerTool('begin_annotation_batch', {
      description: 'Mark the queued annotations in this batch as in progress.',
      inputSchema: batchId, annotations: write,
    }, ({ batchId }) => toolResult(batchSummary(store.begin(batchId))));
    server.registerTool('read_annotation_source', {
      description: 'Read an existing source file relative to the connected project. Use its digest when proposing code changes.',
      inputSchema: batchId.extend({ file }), annotations: readOnly,
    }, ({ batchId, file }) => toolResult(store.readSource(batchId, file)));
    server.registerTool('report_annotation_results', {
      description: 'Report results for individual annotations and optionally propose replacement contents for existing files. The editor shows the proposed diff for approval.',
      inputSchema: batchId.extend({ results: z.array(result).min(1).max(100), changes: z.array(change).max(8).optional() }),
      annotations: write,
    }, ({ batchId, results, changes }) => toolResult(batchSummary(store.report(batchId, results, changes))));

    server.server.setRequestHandler('events/list', { params: z.strictObject({ cursor: z.string().optional() }).default({}) },
      () => ({ events: events ? [{
        name: batchEvent,
        description: 'The editor explicitly sent a batch of annotations for an agent to handle.',
        delivery: ['webhook'],
        inputSchema: { type: 'object', additionalProperties: false, properties: { projectId: { type: 'string', const: store.projectId } } },
        payloadSchema: { type: 'object', additionalProperties: false, required: ['projectId', 'batchId'],
          properties: { projectId: { type: 'string' }, batchId: { type: 'string' } } },
      }] : [] }));
    function eventDelivery() {
      if (!events) throw new ProtocolError(-32015, 'Annotation event storage is unavailable.', { reason: 'storage_unavailable' });
      return events;
    }
    server.server.setRequestHandler('events/subscribe', { params: subscription }, async ({ delivery, ttlMs }) => {
      try { return await eventDelivery().subscribe({ ...delivery, ttlMs }); }
      catch (error) {
        if (error instanceof CallbackError) throw new ProtocolError(-32015, error.message, { reason: error.reason });
        throw error;
      }
    });
    server.server.setRequestHandler('events/unsubscribe', { params: unsubscription }, ({ delivery }) => eventDelivery().unsubscribe(delivery.url));
    return server;
  }, { maxRequestBodySize: 1024 * 1024 });

  app.all(mcpPath, c => mcp.fetch(c.req.raw));
  return Object.assign(app, { close: () => events?.close() });
}
