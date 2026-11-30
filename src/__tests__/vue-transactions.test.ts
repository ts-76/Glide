import { afterEach, expect, test } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { MutationService, contentDigest, type MutationOperation } from '../../packages/server/src/mutation-service.js';
import { HistoryStore } from '../../packages/server/src/history-manager.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

const source = [
  '<script setup lang="ts">',
  'const label = "Hi";',
  '</script>',
  '<template>',
  '  <main class="p-2"><button :disabled="!label">Save</button><span>{{ label }}</span></main>',
  '</template>',
  '',
].join('\n');
const line = 5;
const column = (tag: string) => source.split('\n')[line - 1].indexOf(tag) + 1;

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glide-vue-'));
  roots.push(root);
  fs.writeFileSync(path.join(root, 'App.vue'), source);
  const store = new HistoryStore();
  const service = new MutationService(root, { onPersist: diffs => store.push({ description: 'Edit', diffs }) });
  const operation = (id: string, tag: string, change: MutationOperation['change']): MutationOperation => ({
    operationId: id, filePath: 'App.vue', expectedDigest: contentDigest(source), line, column: column(tag), change });
  return { root, service, store, operation, read: () => fs.readFileSync(path.join(root, 'App.vue'), 'utf8') };
}

test('class, style and text edits save to a Vue template and keep the rest of the file', async () => {
  const f = fixture();
  const result = await f.service.execute('vue-1', [
    f.operation('a', '<main', { type: 'class', property: 'padding', value: 16 }),
    f.operation('b', '<button', { type: 'text', value: 'Send' }),
    f.operation('c', '<button', { type: 'style', authoringRepresentation: 'tailwind', value: { opacity: '0.5' } }),
  ]);
  expect(result.error).toBeUndefined();
  const after = f.read();
  expect(after).toContain('<main class="p-4">');
  expect(after).toContain('<button :disabled="!label" class="opacity-[0.5]">Send</button>');
  expect(after).toContain('<span>{{ label }}</span>');
  expect(after.split('\n').slice(0, 4)).toEqual(source.split('\n').slice(0, 4));
  // Elements after an edit on the same line move; the editor gets their new positions.
  const span = result.selectionRemaps.find(item => item.oldSourceId.endsWith(`App.vue:${line}:${column('<span')}`))!;
  expect(after.split('\n')[line - 1].indexOf('<span') + 1).toBe(span.newCoordinates.column);
  expect(result.selectionRemaps.every(item => /^[a-f0-9]+$/.test(item.newHash))).toBe(true);
});

test('undo restores the Vue file', async () => {
  const f = fixture();
  await f.service.execute('vue-2', [f.operation('a', '<main', { type: 'class', property: 'padding', value: 16 })]);
  const undone = await f.service.restoreHistory('undo-1', f.store, 'undo');
  expect(undone.success).toBe(true);
  expect(f.read()).toBe(source);
});

test('unsupported Vue edits are refused and write nothing', async () => {
  const f = fixture();
  const structural = await f.service.execute('vue-3', [f.operation('a', '<button', { type: 'delete' })]);
  expect(structural.error).toContain('UNSUPPORTED_OPERATION');
  const dynamic = await f.service.execute('vue-4', [f.operation('a', '<span', { type: 'text', value: 'x' })]);
  expect(dynamic.success).toBe(false);
  const missing = await f.service.execute('vue-5', [{ ...f.operation('a', '<main', { type: 'text', value: 'x' }), column: 1 }]);
  expect(missing.error).toContain('NODE_NOT_FOUND');
  expect(f.read()).toBe(source);
});

test('a drag result saves to a Vue template as relative offset utilities', async () => {
  const f = fixture();
  const result = await f.service.execute('vue-6', [
    f.operation('a', '<button', { type: 'layout', authoringRepresentation: 'tailwind', value: { left: '12px', top: '8px' }, layoutPosition: 'static' }),
  ]);
  expect(result.error).toBeUndefined();
  expect(f.read()).toContain('<button :disabled="!label" class="left-3 top-2 relative">Save</button>');
});

test('component tags get no stamp, so a component root keeps the stamp from its own file', async () => {
  const { stampHTMLTemplate } = await import('../../packages/core/src/utils.js');
  const stamped = stampHTMLTemplate(['<template>', '  <main><PlanCard v-for="p in plans" :key="p" /><Card.Header /><plan-list></plan-list></main>', '</template>', ''].join(String.fromCharCode(10)), 'src/App.vue');
  expect(stamped).toContain('<main data-gl-source="src/App.vue:2:3">');
  expect(stamped).toContain('<PlanCard v-for');
  expect(stamped).toContain('<Card.Header />');
  expect(stamped).toContain('<plan-list data-gl-source=');
});

test('inspects and moves a static style into one authored class and restores the template', async () => {
  const f = fixture();
  const original = source.replace('<button', '<button class="current" style="margin-left: 12px; color: red"');
  fs.writeFileSync(path.join(f.root, f.operation('read', '<button', { type: 'text' }).filePath), original);
  const edit = { ...f.operation('read', '<button', { type: 'text' }), expectedDigest: contentDigest(original) };
  const inline = f.service.inspectInlineStyles(edit.filePath, edit);
  expect(inline).toMatchObject({ digest: edit.expectedDigest, declarations: { marginLeft: '12px', color: 'red' }, staticClasses: ['current'] });
  const css = '/* authored */';
  const sheet = path.join(f.root, 'page.css');
  fs.writeFileSync(sheet, css);
  const moved = await f.service.execute('move-inline', [
    { ...edit, operationId: 'remove', change: { type: 'remove-style', value: ['marginLeft', 'color'], removeEmptyAttribute: true } },
    { ...edit, operationId: 'append', change: { type: 'append-class', value: 'app-button' } },
    { ...edit, operationId: 'rule', filePath: 'page.css', expectedDigest: contentDigest(css), column: 1, line: 1,
      change: { type: 'css-rule', value: { selector: '.app-button', media: null, property: 'color', value: 'red', createBase: true } } },
  ]);
  expect(moved.success, moved.error).toBe(true);
  expect(f.read()).toContain('<button class="current app-button"');
  expect(f.read()).not.toContain('style="margin-left:');
  expect(await f.service.restoreHistory('undo-inline', f.store, 'undo')).toMatchObject({ success: true });
  expect(f.read()).toBe(original);
  expect(fs.readFileSync(sheet, 'utf8')).toBe(css);
});

test('refuses to inspect or remove a dynamic style binding', async () => {
  const f = fixture();
  const original = source.replace('<button', '<button :style="label"');
  const edit = { ...f.operation('remove', '<button', { type: 'remove-style', value: ['color'] }), expectedDigest: contentDigest(original) };
  fs.writeFileSync(path.join(f.root, edit.filePath), original);
  expect(() => f.service.inspectInlineStyles(edit.filePath, edit)).toThrow(/^UNSUPPORTED_OPERATION:/);
  expect(await f.service.execute('remove-dynamic', [edit])).toMatchObject({ success: false, error: expect.stringMatching(/^UNSUPPORTED_OPERATION:/) });
  expect(f.read()).toBe(original);
});
