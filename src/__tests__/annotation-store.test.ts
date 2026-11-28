import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { AnnotationStore } from '../../packages/server/src/annotation-store.js';
import { HistoryStore } from '../../packages/server/src/history-manager.js';
import { MutationService } from '../../packages/server/src/mutation-service.js';

const roots: string[] = [];
const original = 'export const Panel = () => <button>Before</button>;\n';
const replacement = 'export const Panel = () => <section><button>After</button></section>;\n';

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'glide-annotations-')));
  roots.push(root);
  const file = join(root, 'Panel.tsx');
  writeFileSync(file, original);
  const history = new HistoryStore();
  const mutations = new MutationService(root, { onPersist: diffs => history.push({ description: 'Apply source', diffs }) });
  const store = new AnnotationStore(root, mutations);
  const anchor = { url: '/', x: 10, y: 30, viewportWidth: 800, viewportHeight: 600, source: file + ':1:28' };
  return { root, file, history, mutations, store, anchor, read: () => readFileSync(file, 'utf8') };
}

afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

test('retains draft comments, batches on demand, and reviews, applies and undoes a code proposal', async () => {
  const f = fixture();
  const note = f.store.create('Wrap the action in a section', f.anchor);
  const second = f.store.create('Confirm the mobile behavior', f.anchor);
  expect(f.store.pendingBatches()).toEqual([]);
  expect(note.anchor.source).toBe('Panel.tsx:1:28');
  const { batchId } = f.store.submit([note.id, second.id]);
  expect(f.store.submit([note.id, second.id]).batchId).toBe(batchId);
  expect(f.store.pendingBatches()).toHaveLength(1);
  expect(f.store.begin(batchId).annotations.map(item => item.status)).toEqual(['running', 'running']);
  const { file, expectedDigest } = f.store.readSource(batchId, 'Panel.tsx');
  const results = [
    { id: note.id, status: 'done' as const, message: 'Wrapped the action.' },
    { id: second.id, status: 'needs_review' as const, message: 'Confirm in the target browser.' },
  ];
  f.store.report(batchId, results, [{ file, expectedDigest, content: replacement }]);
  expect(new AnnotationStore(f.root, f.mutations).list().map(item => item.status)).toEqual(['done', 'needs_review']);
  expect((await f.store.review(batchId)).map(item => item.file)).toEqual(['Panel.tsx']);
  expect(f.read()).toBe(original);
  await f.store.apply(batchId);
  await f.store.apply(batchId);
  expect(f.read()).toBe(replacement);
  expect(f.store.list().map(item => item.status)).toEqual(['applied', 'needs_review']);
  expect(f.history.getState().stack).toHaveLength(1);
  const restored = await f.mutations.restoreHistory('undo-annotation', f.history, 'undo');
  expect(restored.success).toBe(true);
  expect(f.read()).toBe(original);
});

test('rejects applying a proposal after the underlying source changed', async () => {
  const f = fixture();
  const note = f.store.create('Change structure', f.anchor);
  const { batchId } = f.store.submit([note.id]);
  const { file, expectedDigest } = f.store.readSource(batchId, 'Panel.tsx');
  f.store.report(batchId, [{ id: note.id, status: 'done', message: 'Proposed' }],
    [{ file, expectedDigest, content: replacement }]);
  await f.store.review(batchId);
  writeFileSync(f.file, '// changed externally\n' + original);
  await expect(f.store.apply(batchId)).rejects.toThrow(/STALE_DIGEST/);
  expect(f.read()).toBe('// changed externally\n' + original);
  expect(f.store.list()[0].status).toBe('done');
});
