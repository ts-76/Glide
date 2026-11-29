import { createHash, timingSafeEqual } from 'node:crypto';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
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
}) {
  const { store } = options;
  const app = new Hono();
  const editorKey = digest(options.editorToken);
  const mcpKey = digest(options.mcpToken);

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
          return c.json({ annotations: store.list(), ...submitted });
        }
        case 'scan-inline': return c.json({ annotations: store.list(), scan: store.scanInlineStyles() });
        case 'submit-inline': {
          const submitted = store.submitInlineStyles(command.batchId, command.items, command.viewport);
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

  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  const mcp = createMcpHandler(() => {
    const server = new McpServer({ name: 'glide-annotations', version: '1.0.0' }, {
      instructions: 'Glide users queue selected annotations and inline styles for a coding agent. '
        + 'When asked to process a request, use the supplied batch ID or list_annotation_batches to locate it. '
        + 'Read the batch, mark it in progress, then read its source files with read_annotation_source. '
        + 'Return per-item results and proposed source contents with report_annotation_results so the user can review the diff in Glide.',
    });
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

    return server;
  }, { maxRequestBodySize: 1024 * 1024 });

  app.all(mcpPath, c => mcp.fetch(c.req.raw));
  return app;
}
