import { afterEach, describe, expect, test } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { MutationService, contentDigest, type MutationOperation } from '../../packages/server/src/mutation-service.js';
import { HistoryStore } from '../../packages/server/src/history-manager.js';
import { sourcePreview } from '../../packages/server/src/source-preview.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture(rename?: typeof fs.renameSync) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glide-transaction-'));
  roots.push(root);
  const source = 'const A = () => <button className="p-2">A</button>;';
  for (const file of ['A.tsx', 'B.tsx']) fs.writeFileSync(path.join(root, file), source);
  const history: unknown[] = [];
  const service = new MutationService(root, { rename, onPersist: diffs => { history.push(diffs); } });
  const operation = (file: string, id: string): MutationOperation => ({
    operationId: id, filePath: file, expectedDigest: contentDigest(source), line: 1,
    column: source.indexOf('<button') + 1, change: { type: 'class', property: 'padding', value: 16 },
  });
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  return { root, source, service, operation, read, history };
}

describe('Mutation transactions', () => {
  test.each(['external', 'write-failure', 'success'])('restores history safely: %s', async mode => {
    const f = fixture();
    const store = new HistoryStore();
    let calls = 0;
    const service = new MutationService(f.root, {
      onPersist: diffs => store.push({ description: 'Edit two files', diffs }),
      rename: (from, to) => {
        if (mode === 'write-failure' && ++calls === 4) throw new Error('Injected undo failure.');
        fs.renameSync(from, to);
      },
    });
    const result = await service.execute('edit', [f.operation('A.tsx', 'one'), f.operation('B.tsx', 'two')]);
    expect(result.success).toBe(true);
    const after = f.read('A.tsx');
    if (mode === 'external') fs.writeFileSync(path.join(f.root, 'B.tsx'), '// External edit.\n' + after);
    const expectedB = f.read('B.tsx');
    const restored = await service.restoreHistory('undo', store, 'undo');
    expect(restored.success).toBe(mode === 'success');
    expect(store.getState().currentIndex).toBe(mode === 'success' ? -1 : 0);
    expect(f.read('A.tsx')).toBe(mode === 'success' ? f.source : after);
    expect(f.read('B.tsx')).toBe(mode === 'success' ? f.source : expectedB);
  });

  test('resolves same-line targets before a style insertion changes coordinates', async () => {
    const f = fixture();
    const source = 'const A = () => <><button>A</button><button>B</button></>;';
    fs.writeFileSync(path.join(f.root, 'A.tsx'), source);
    const first = { ...f.operation('A.tsx', 'one'), expectedDigest: contentDigest(source),
      column: source.indexOf('<button') + 1, change: { type: 'style', value: { color: 'red' } } };
    const second = { ...first, operationId: 'two', column: source.lastIndexOf('<button') + 1,
      change: { type: 'text', value: 'Second' } };
    const result = await f.service.execute('same-line', [first, second]);
    expect(result.success).toBe(true);
    expect(f.read('A.tsx')).toContain('>A</button>');
    expect(f.read('A.tsx')).toContain('>Second</button>');
    expect(result.selectionRemaps.filter(remap => remap.oldSourceId.startsWith('A.tsx:'))).toHaveLength(2);
  });

  test('keeps every file and history unchanged when operation two fails', async () => {
    const f = fixture();
    const second = f.operation('B.tsx', 'two');
    second.change.type = 'unknown';
    const result = await f.service.execute('batch', [f.operation('A.tsx', 'one'), second]);
    expect(result.success).toBe(false);
    expect(result.operationResults.every(item => !item.ok)).toBe(true);
    expect(f.read('A.tsx')).toBe(f.source);
    expect(f.read('B.tsx')).toBe(f.source);
    expect(f.history).toHaveLength(0);
  });

  test('retries a rename that Windows refuses while another process has the file open', async () => {
    let calls = 0;
    const f = fixture((from, to) => {
      if (++calls <= 2) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      fs.renameSync(from, to);
    });
    const result = await f.service.execute('busy', [f.operation('A.tsx', 'one')]);
    expect(result.success).toBe(true);
    expect(f.read('A.tsx')).not.toBe(f.source);
  });

  test('says there is nothing to undo or redo instead of reporting a history error', async () => {
    const f = fixture();
    const store = new HistoryStore();
    await expect(f.service.restoreHistory('undo', store, 'undo')).rejects.toThrow(/^NOTHING_TO_UNDO: Nothing to undo\.$/);
    await expect(f.service.restoreHistory('redo', store, 'redo')).rejects.toThrow(/^NOTHING_TO_REDO: Nothing to redo\.$/);
  });

  test('restores file one when the second rename fails', async () => {
    let calls = 0;
    const f = fixture((from, to) => {
      if (++calls === 2) throw new Error('Injected write failure.');
      fs.renameSync(from, to);
    });
    const result = await f.service.execute('batch', [f.operation('A.tsx', 'one'), f.operation('B.tsx', 'two')]);
    expect(result.success).toBe(false);
    expect(f.read('A.tsx')).toBe(f.source);
    expect(f.read('B.tsx')).toBe(f.source);
    expect(f.history).toHaveLength(0);
    expect(fs.readdirSync(f.root).sort()).toEqual(['A.tsx', 'B.tsx']);
  });

  test('returns the same result for a retry without another write', async () => {
    const f = fixture();
    const operations = [f.operation('A.tsx', 'one'), f.operation('B.tsx', 'two')];
    const first = await f.service.execute('batch', operations);
    const second = await f.service.execute('batch', operations);
    expect(first.success).toBe(true);
    expect(second).toEqual(first);
    expect(f.history).toHaveLength(1);
  });

  test('preserves an external edit when the expected digest is stale', async () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.root, 'B.tsx'), '// External edit.\n' + f.source);
    const result = await f.service.execute('batch', [f.operation('A.tsx', 'one'), f.operation('B.tsx', 'two')]);
    expect(result.error).toContain('STALE_DIGEST');
    expect(f.read('A.tsx')).toBe(f.source);
    expect(f.read('B.tsx')).toBe('// External edit.\n' + f.source);
    expect(f.history).toHaveLength(0);
  });

  test('reviews the exact text and styles that one multi-file transaction will save', async () => {
    const f = fixture();
    const edits = [
      { ...f.operation('A.tsx', 'style'), change: { type: 'style', value: { color: 'red' } } },
      { ...f.operation('A.tsx', 'text-a'), change: { type: 'text', value: 'Review & apply' } },
      { ...f.operation('B.tsx', 'text-b'), change: { type: 'text', value: 'Second file' } },
    ];
    const preview = await f.service.preview(edits);
    expect(preview.success).toBe(true);
    expect(f.history).toHaveLength(0);
    expect(f.read('A.tsx')).toBe(f.source);
    expect(f.read('B.tsx')).toBe(f.source);
    expect(fs.readdirSync(f.root).sort()).toEqual(['A.tsx', 'B.tsx']);
    const saved = await f.service.execute('save-review', edits);
    expect(saved.success).toBe(true);
    expect(f.history).toHaveLength(1);
    expect(preview).toEqual({ success: true, files: ['A.tsx', 'B.tsx'].map(file => ({
      file, hunks: [{ beforeStart: 1, afterStart: 1, lines: [
        { kind: 'remove', text: f.source }, { kind: 'add', text: f.read(file) },
      ] }],
    })) });
  });

  test('guards a review and apply against changes to the captured source', async () => {
    const f = fixture();
    const edits = [{ ...f.operation('A.tsx', 'text'), change: { type: 'text', value: 'Reviewed' } }];
    expect((await f.service.preview(edits)).success).toBe(true);
    const changed = '// Outside the editor.\n' + f.source;
    fs.writeFileSync(path.join(f.root, 'A.tsx'), changed);
    expect(await f.service.preview(edits)).toMatchObject({ success: false, error: expect.stringMatching(/^STALE_DIGEST/) });
    expect(await f.service.execute('save-stale-review', edits)).toMatchObject({ success: false, error: expect.stringMatching(/^STALE_DIGEST/) });
    expect(f.read('A.tsx')).toBe(changed);
    expect(f.history).toHaveLength(0);
  });

  test('edits and restores base and media-scoped CSS rules in one transaction', async () => {
    const f = fixture();
    const store = new HistoryStore();
    const service = new MutationService(f.root, { onPersist: diffs => store.push({ description: 'Grid columns', diffs }) });
    const original = '.steps {\n  grid-template-columns: repeat(3, 1fr);\n}\n\n'
      + '@media (max-width:600px) {\n  .steps { grid-template-columns: 1fr !important; }\n}\n';
    fs.writeFileSync(path.join(f.root, 'page.css'), original);
    const scoped = { selector: '.steps', media: '(max-width: 600px)' };
    const { digest, declarations, important } = service.inspectCssRule('page.css', scoped);
    expect(declarations).toEqual({ 'grid-template-columns': '1fr' });
    expect(important).toEqual(['grid-template-columns']);
    const operation = (id: string, media: string | null, value: string | null): MutationOperation => ({
      operationId: id, filePath: 'page.css', expectedDigest: digest, line: 1, column: 1,
      change: { type: 'css-rule', value: { selector: scoped.selector, media, property: 'grid-template-columns', value } },
    });
    const edits = [operation('desktop', null, 'repeat(2, 1fr)'), operation('phone', scoped.media, 'minmax(0, 1fr)')];
    expect(await service.preview(edits)).toMatchObject({ success: true, files: [{ file: 'page.css' }] });
    expect(f.read('page.css')).toBe(original);
    expect(await service.execute('apply-css', edits)).toMatchObject({ success: true, selectionRemaps: [] });
    const saved = original.replace('repeat(3, 1fr)', 'repeat(2, 1fr)').replace('1fr !important', 'minmax(0, 1fr) !important');
    expect(f.read('page.css')).toBe(saved);
    expect(store.getState().stack).toHaveLength(1);
    expect(await service.restoreHistory('undo-css', store, 'undo')).toMatchObject({ success: true });
    expect(f.read('page.css')).toBe(original);
    expect(await service.restoreHistory('redo-css', store, 'redo')).toMatchObject({ success: true });
    expect(f.read('page.css')).toBe(saved);
    const clear = { ...operation('clear-phone', scoped.media, null), expectedDigest: contentDigest(saved) };
    expect(await service.execute('clear-responsive-rule', [clear])).toMatchObject({ success: true });
    expect(service.inspectCssRule('page.css', scoped).declarations).toEqual({});
    expect(service.inspectCssRule('page.css', { ...scoped, media: null }).declarations)
      .toEqual({ 'grid-template-columns': 'repeat(2, 1fr)' });
  });

  test('refuses ambiguous, multiple or stale CSS targets before writing other files', async () => {
    const f = fixture();
    const css = '.steps { color: red; }\n.steps { color: green; }\n';
    fs.writeFileSync(path.join(f.root, 'page.css'), css);
    const target = { selector: '.steps', media: null };
    expect(() => f.service.inspectCssRule('page.css', target)).toThrow(/^AMBIGUOUS_TARGET/);
    const operation = (source: string, value: string): MutationOperation => ({
      operationId: 'css', filePath: 'page.css', expectedDigest: contentDigest(source), line: 1, column: 1,
      change: { type: 'css-rule', value: { ...target, property: 'color', value } },
    });
    expect(await f.service.execute('ambiguous-css', [f.operation('A.tsx', 'jsx'), operation(css, 'blue')]))
      .toMatchObject({ success: false, error: expect.stringMatching(/^AMBIGUOUS_TARGET/) });
    expect(f.read('A.tsx')).toBe(f.source);
    expect(f.read('page.css')).toBe(css);
    const unique = '.steps { color: red; }\n';
    fs.writeFileSync(path.join(f.root, 'page.css'), unique);
    expect(await f.service.execute('stale-css', [operation(css, 'blue')]))
      .toMatchObject({ success: false, error: expect.stringMatching(/^STALE_DIGEST/) });
    expect(await f.service.execute('multiple-declarations', [operation(unique, 'blue; margin: 0')]))
      .toMatchObject({ success: false, error: expect.stringMatching(/^INVALID_VALUE/) });
    expect(f.read('page.css')).toBe(unique);
    expect(f.history).toHaveLength(0);
  });

  test('inspects and removes an exact inline property without rewriting a shorthand', async () => {
    const f = fixture();
    const original = 'const A = () => <button id=\'card\' style={{ padding: \'1rem\', color: \'var(--tone)\', fontWeight: 700 }}>A</button>;';
    fs.writeFileSync(path.join(f.root, 'A.tsx'), original);
    const expectedDigest = contentDigest(original);
    const source = { line: 1, column: original.indexOf('<button') + 1, expectedDigest };
    expect(f.service.inspectInlineStyles('A.tsx', source).declarations)
      .toEqual({ padding: '1rem', color: 'var(--tone)', fontWeight: '700' });
    const edit = { ...f.operation('A.tsx', 'remove'), ...source,
      change: { type: 'remove-style', value: ['color', 'paddingTop'] } };
    expect(await f.service.preview([edit])).toMatchObject({ success: true, files: [{ file: 'A.tsx' }] });
    expect(f.read('A.tsx')).toBe(original);
    expect(await f.service.execute('apply-remove', [edit])).toMatchObject({ success: true });
    expect(f.read('A.tsx')).toBe(original.replace("color: 'var(--tone)', ", ''));
    expect(() => f.service.inspectInlineStyles('A.tsx', source)).toThrow(/^STALE_DIGEST/);
  });

  test.each([false, true])('moves the last inline declaration and respects earlier spreads (%s)', async spread => {
    const f = fixture();
    const source = `const A = () => <div ${spread ? '{...props} ' : ''}className="card" style={{ marginLeft: '12px' }} />;`;
    const css = '.card { margin-left: 8px; margin: 2px; }\n@media (max-width: 600px) { .card { margin-left: 6px; } }\n';
    fs.writeFileSync(path.join(f.root, 'A.tsx'), source);
    const sheet = path.join(f.root, 'page.css');
    fs.writeFileSync(sheet, css);
    const edits: MutationOperation[] = [
      { ...f.operation('page.css', 'base'), expectedDigest: contentDigest(css), column: 1,
        change: { type: 'css-rule', value: { selector: '.card', media: null, property: 'margin-left', value: '12px', moveToEnd: true } } },
      { ...f.operation('A.tsx', 'inline'), expectedDigest: contentDigest(source), column: source.indexOf('<div') + 1,
        change: { type: 'remove-style', value: ['marginLeft'], removeEmptyAttribute: true } },
    ];
    expect(await f.service.preview(edits)).toMatchObject({ success: true, files: [{ file: 'page.css' }, { file: 'A.tsx' }] });
    const changed = css + '/* changed after review */\n';
    fs.writeFileSync(sheet, changed);
    expect(await f.service.execute('stale-move', edits)).toMatchObject({ success: false, error: expect.stringMatching(/^STALE_DIGEST/) });
    expect(f.read('A.tsx')).toBe(source);
    expect(f.read('page.css')).toBe(changed);
    fs.writeFileSync(sheet, css);
    expect(await f.service.execute('move', edits)).toMatchObject({ success: true });
    expect(f.read('page.css')).toBe(css.replace('margin-left: 8px; margin: 2px;', 'margin: 2px; margin-left: 12px;'));
    const jsx = f.read('A.tsx');
    expect(jsx).not.toContain('marginLeft');
    if (spread) expect(jsx).toMatch(/\{\.\.\.props\} className="card" style=\{\{\s*\}\}/);
    else expect(jsx).not.toContain('style=');
  });

  test('leaves dynamic inline style declarations unchanged', async () => {
    const f = fixture();
    const original = 'const A = () => <button style={{ ...theme, color: "red" }}>A</button>;';
    fs.writeFileSync(path.join(f.root, 'A.tsx'), original);
    const source = { line: 1, column: original.indexOf('<button') + 1, expectedDigest: contentDigest(original) };
    expect(() => f.service.inspectInlineStyles('A.tsx', source)).toThrow(/^UNSUPPORTED_OPERATION/);
    expect(await f.service.execute('remove-dynamic', [{ ...f.operation('A.tsx', 'remove'), ...source,
      change: { type: 'remove-style', value: ['color'] } }]))
      .toMatchObject({ success: false, error: expect.stringMatching(/^UNSUPPORTED_OPERATION/) });
    expect(f.read('A.tsx')).toBe(original);
  });

  test('whole-text editing preserves dynamic JSX children', async () => {
    const f = fixture();
    const original = 'const A = () => <button>{prefix} suffix</button>;';
    fs.writeFileSync(path.join(f.root, 'A.tsx'), original);
    const source = { line: 1, column: original.indexOf('<button') + 1, expectedDigest: contentDigest(original) };
    expect(f.service.inspectInlineStyles('A.tsx', source)).toMatchObject({ textEditable: false });
    const edit = { ...f.operation('A.tsx', 'whole-text'), ...source, change: { type: 'text', value: 'New', wholeLiteral: true } };
    expect(await f.service.preview([edit])).toMatchObject({ success: false });
    expect(await f.service.execute('whole-text', [edit])).toMatchObject({ success: false });
    expect(f.read('A.tsx')).toBe(original);
  });

  test('keeps source review compact while preserving exact line positions across edits', () => {
    const before = [
      'remove', 'keep 1', 'keep 2', 'keep 3', 'omitted unchanged', 'keep 5', 'keep 6', 'replace', 'keep 8',
    ];
    const after = [...before.slice(1, -2), 'new line A', 'new line B', before.at(-1)];
    const report = sourcePreview([{ file: 'A.tsx', before: before.join('\n'), after: after.join('\n') }]);
    expect(report[0].hunks.map(hunk => [hunk.beforeStart, hunk.afterStart])).toEqual([[1, 1], [6, 5]]);
    expect(report[0].hunks.flatMap(hunk => hunk.lines.filter(line => line.kind !== 'context'))).toEqual([
      { kind: 'remove', text: 'remove' }, { kind: 'remove', text: 'replace' },
      { kind: 'add', text: 'new line A' }, { kind: 'add', text: 'new line B' },
    ]);
    expect(JSON.stringify(report)).not.toContain('omitted unchanged');
    expect(() => sourcePreview([{ file: 'A.tsx', before: 'a', after: 'x\n'.repeat(300) }])).toThrow(/^PREVIEW_LIMIT/);
  });
});
