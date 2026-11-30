import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { inspectorRules } from '../../packages/core/src/inspector-rules.js';
import { cssModuleSources } from '../../packages/ast-writer/src/css-modules.js';
import { inspectCssRule, transformCssRules } from '../../packages/server/src/css-rule-mutations.js';
import { HistoryStore } from '../../packages/server/src/history-manager.js';
import { MutationService } from '../../packages/server/src/mutation-service.js';

const target = (selector: string, media: string | null = null) => ({ selector, media });
const scss = 'card.scss';

describe('SCSS rule targets', () => {
  const source = `$ink: #111;
.card {
  // Keep the authored comment.
  color: $ink;
  .title { font-size: 1rem; }
  &:hover { color: red !important; }
  &.is-active { opacity: 1; }
  &-badge { color: navy; }
  @media (min-width:600px) {
    padding: 2rem;
    & > .title { color: black; }
  }
}
`;

  test.each([
    ['.card .title', null, 'font-size', '1rem'],
    ['.card:hover', null, 'color', 'red'],
    ['.card.is-active', null, 'opacity', '1'],
    ['.card-badge', null, 'color', 'navy'],
    ['.card', '(min-width: 600px)', 'padding', '2rem'],
    ['.card>.title', '(min-width: 600px)', 'color', 'black'],
  ])('resolves %s in %s', (selector, media, property, value) => {
    expect(inspectCssRule(source, target(selector, media), scss).declarations).toEqual({ [property]: value });
  });

  test('preserves Sass formatting and priority when writing a compiled selector', () => {
    const hover = target('.card:hover');
    expect(inspectCssRule(source, hover, scss).important).toEqual(['color']);
    const edited = transformCssRules(source, [
      { ...hover, property: 'color', value: 'blue' },
      { ...target('.card', '(min-width: 600px)'), property: 'padding', value: '3rem' },
    ], scss);
    expect(edited).toBe(source.replace('red !important', 'blue !important').replace('2rem', '3rem'));
    expect(transformCssRules(source, [{ ...hover, property: 'padding', value: '1rem' }], scss))
      .toContain('&:hover { color: red !important; padding: 1rem; }');
  });

  test('returns authored variable and function text and refuses writes to either', () => {
    const authored = source.replace('color: $ink;', 'color: $ink;\n  width: math.div(2rem, 2);\n  margin: var(--space);');
    const card = target('.card');
    expect(inspectCssRule(authored, card, scss)).toMatchObject({
      declarations: { color: '$ink', width: 'math.div(2rem, 2)', margin: 'var(--space)' },
      readOnly: { color: 'Sass variable $ink is read-only.', width: expect.stringContaining('math.div') },
    });
    for (const property of ['color', 'width']) {
      expect(() => transformCssRules(authored, [{ ...card, property, value: null }], scss))
        .toThrow(/^UNSUPPORTED_OPERATION:/);
    }
  });

  test.each([
    ['@mixin make { .card { color: red } } @include make;', '.card'],
    ['%base { color: red; }', '%base'],
    ['@each $x in card { .#{$x} { color: red; } }', '.card'],
    ['@for $x from 1 through 2 { .card-#{$x} { color: red; } }', '.card-1'],
    ['@if true { .card { color: red; } }', '.card'],
    ['.#{card} { color: red; }', '.card'],
  ])('refuses dynamic Sass rule %s', (authored, selector) => {
    expect(() => inspectCssRule(authored, target(selector), scss)).toThrow(/^UNSUPPORTED_OPERATION:/);
    expect(() => transformCssRules(authored, [{ ...target(selector), property: 'color', value: 'blue' }], scss))
      .toThrow(/^UNSUPPORTED_OPERATION:/);
  });

  test.each([
    ['.card { @include color; padding: 4px; }', '.card { @include color; padding: 4px; color: blue; }'],
    ['%base { color: red; } .card { @extend %base; }', '%base { color: red; } .card { @extend %base; color: blue; }'],
  ])('edits the authored declarations of a rule that includes or extends %s', (authored, expected) => {
    expect(transformCssRules(authored, [{ ...target('.card'), property: 'color', value: 'blue' }], scss)).toBe(expected);
  });

  test('refuses indented Sass and ambiguous flattened selectors', () => {
    expect(() => inspectCssRule('.card\n  color: red', target('.card'), 'card.sass')).toThrow(/Indented \.sass/);
    expect(() => inspectCssRule('.card { .title { color: red; } } .card .title { color: blue; }',
      target('.card .title'), scss)).toThrow(/^AMBIGUOUS_TARGET:/);
  });
});

describe('CSS Modules', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  test.each(['Card.module.css', 'Card.module.scss'])('saves and undoes a local selector in %s', async file => {
    const root = mkdtempSync(join(tmpdir(), 'glide-module-'));
    roots.push(root);
    const store = new HistoryStore();
    const service = new MutationService(root, { onPersist: diffs => store.push({ description: 'Update color', diffs }) });
    const path = join(root, file);
    const original = '.card { color: red; }\n';
    const card = target('.card');
    writeFileSync(path, original);
    const styles = service.inspectCssRule(file, card);
    expect(styles.declarations).toEqual({ color: 'red' });
    expect(await service.execute('update', [{
      filePath: file, line: 1, column: 1, expectedDigest: styles.digest, operationId: 'color',
      change: { type: 'css-rule', value: { ...card, property: 'color', value: 'blue' } },
    }])).toMatchObject({ success: true });
    expect(readFileSync(path, 'utf8')).toBe(original.replace('red', 'blue'));
    expect(await service.restoreHistory('undo', store, 'undo')).toMatchObject({ success: true });
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  test('keeps :global rules read-only and accepts explicit :local selectors', () => {
    expect(() => inspectCssRule(':global(.card) { color: red; }', target('.card'), 'Card.module.css'))
      .toThrow(/^UNSUPPORTED_OPERATION:/);
    expect(inspectCssRule(':local(.card) { color: red; }', target('.card'), 'Card.module.css').declarations)
      .toEqual({ color: 'red' });
  });

  test('finds class references, respects lexical bindings and tracks conditional alternatives', () => {
    const source = [
      "import styles from './Card.module.scss';",
      "import layout from '../Layout.module.css';",
      "const A = () => <div className={cn(styles.card, clsx(styles['card-title'], flag && styles.active),",
      '  `prefix ${flag ? layout.first : layout.second}`, { [styles.selected]: flag }, styles[key])} />;',
      "const B = (styles: { card: string }) => <div className={styles.card} />;",
    ];
    expect(cssModuleSources(source.join('\n'), 3, source[2].indexOf('<div') + 1)).toEqual([
      { importPath: './Card.module.scss', local: 'card', conditional: false, editable: true },
      { importPath: './Card.module.scss', local: 'card-title', conditional: false, editable: true },
      { importPath: './Card.module.scss', local: 'active', conditional: true, editable: true },
      { importPath: '../Layout.module.css', local: 'first', conditional: true, editable: true },
      { importPath: '../Layout.module.css', local: 'second', conditional: true, editable: true },
      { importPath: './Card.module.scss', local: 'selected', conditional: true, editable: true },
      { importPath: './Card.module.scss', local: '', conditional: false, editable: false, reason: expect.any(String) },
    ]);
    expect(cssModuleSources(source.join('\n'), 5, source[4].indexOf('<div') + 1)).toEqual([]);
  });
});

test.each([
  ['@import "tailwindcss";\n.card { color: red; }', '.p-4'],
  ['@tailwind utilities;\n.card { color: red; }', '.p-4'],
  ['.card { color: red; }', '.x1abc23'],
])('reports compiled CSS without an authored source rule', (source, selector) => {
  const generated = target(selector);
  expect(() => inspectCssRule(source, generated)).toThrow(/^GENERATED_RULE:/);
  const change = { ...generated, property: 'color', value: 'blue' };
  expect(() => transformCssRules(source, [change])).toThrow(/^GENERATED_RULE:/);
  expect(() => transformCssRules(source, [{ ...change, createBase: true }])).toThrow(/^GENERATED_RULE:/);
  expect(inspectCssRule(source, target('.card')).declarations).toEqual({ color: 'red' });
});

test('inspector includes SCSS and marks absent selectors when a Tailwind source map is available', () => {
  const authored = '@import "tailwindcss";\n.card { color: red; }';
  const map = Buffer.from(JSON.stringify({ sources: ['app.css'], sourcesContent: [authored] })).toString('base64');
  class StyleOwner {
    constructor(readonly file: string, readonly textContent: string) {}
    getAttribute(name: string) { return name === 'data-vite-dev-id' ? this.file : null; }
  }
  class SourceSheet {
    cssRules: { type: number; selectorText: string }[] = [];
    replaceSync(css: string) {
      expect(css.trim()).toBe('.card { color: red; }');
      this.cssRules = [{ type: 1, selectorText: '.card' }];
    }
  }
  const rule = (selectorText: string) => ({ type: 1, selectorText });
  const win = {
    atob,
    document: { styleSheets: [
      { ownerNode: new StyleOwner('/app/app.css', `/*# sourceMappingURL=data:application/json;base64,${map} */`),
        cssRules: [rule('.card'), rule('.p-4')] },
      { ownerNode: new StyleOwner('/app/card.scss', ''), cssRules: [rule('.card .title')] },
      { ownerNode: new StyleOwner('/app/card.sass', ''), cssRules: [rule('.card')] },
    ] },
  } as unknown as Window;
  vi.stubGlobal('Element', StyleOwner);
  vi.stubGlobal('CSSStyleSheet', SourceSheet);
  try {
    expect(inspectorRules(win, { matches: () => true } as unknown as Element)).toEqual([
      { file: '/app/app.css', ...target('.card') },
      { file: '/app/app.css', ...target('.p-4'), generated: true },
      { file: '/app/card.scss', ...target('.card .title') },
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('a new SCSS declaration goes before nested rules, after the rule own declarations', async () => {
  const { transformCssRules } = await import('../../packages/server/src/css-rule-mutations.js');
  const authored = '.card {\n  @include panel;\n  padding: 4px;\n\n  &:hover { color: red; }\n}\n';
  const result = transformCssRules(authored, [{ selector: '.card', media: null, property: 'padding-top', value: '8px' }], 'Card.scss');
  expect(result).toBe('.card {\n  @include panel;\n  padding: 4px;\n  padding-top: 8px;\n\n  &:hover { color: red; }\n}\n');
});

describe('new stylesheet rules', () => {
  test.each(['card.css', 'card.scss', 'card.module.css', 'card.module.scss'])('creates root class and state rules in %s', file => {
    const input = '.existing { color: red }\n@media (min-width: 20px) { .card { color: blue } }';
    const create = (selector: string) => ({ selector, media: null, property: 'color', value: 'navy', createBase: true });
    const result = transformCssRules(input, [create('.card'), create('.card:focus-visible')], file);
    expect(result).toMatch(/\.card\s*\{[^}]*\}\s*\.card:focus-visible\s*\{[^}]*\}\s*@media/);
    expect(inspectCssRule(result, target('.card:focus-visible'), file).declarations).toEqual({ color: 'navy' });
    expect(() => transformCssRules(result, [create('.card:focus-visible')], file)).toThrow(/^INVALID_TARGET:/);
  });

  test('refuses a duplicate nested SCSS state, generated selectors, Tailwind entries and Sass values', () => {
    const create = { selector: '.card:hover', media: null, property: 'color', value: 'red', createBase: true };
    expect(() => transformCssRules('.card { &:hover { color: blue; } }', [create], scss)).toThrow(/^INVALID_TARGET:/);
    expect(() => transformCssRules('', [{ ...create, selector: '.x9abcde:hover' }], scss)).toThrow(/^GENERATED_RULE:/);
    expect(() => transformCssRules('@import "tailwindcss";', [create], scss)).toThrow(/^GENERATED_RULE:/);
    expect(() => transformCssRules('', [create], 'card.sass')).toThrow(/^UNSUPPORTED_OPERATION:/);
    expect(() => transformCssRules('', [{ ...create, media: '(min-width: 20px)' }], scss)).toThrow(/^INVALID_TARGET:/);
    expect(() => transformCssRules('', [{ ...create, value: '$ink' }], scss)).toThrow(/^UNSUPPORTED_OPERATION:/);
  });

  test('moves shorthand and longhand to the end of an existing media rule in edit order', () => {
    const input = '@media (min-width: 20px) { .card { margin-left: 1px; margin: 2px; color: red; } }';
    const scope = target('.card', '(min-width: 20px)');
    const result = transformCssRules(input, [
      { ...scope, property: 'margin', value: '3px', moveToEnd: true },
      { ...scope, property: 'margin-left', value: '4px', moveToEnd: true },
    ]);
    expect(result).toContain('.card { color: red; margin: 3px; margin-left: 4px; }');
  });
});
