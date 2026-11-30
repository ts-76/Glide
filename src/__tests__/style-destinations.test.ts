import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import postcss from 'postcss';
import { HistoryStore } from '../../packages/server/src/history-manager.js';
import { MutationService, contentDigest } from '../../packages/server/src/mutation-service.js';
import { afterEach, expect, test, vi } from 'vitest';
import { inspectorRules } from '../../packages/core/src/inspector-rules.js';
import type { StyleSources } from '../../packages/core/src/style-sources.js';
import { createEditorSession } from '../../packages/overlay/src/react-editor/session.js';
import type { CssDestination } from '../../packages/overlay/src/react-editor/editor-model.js';
import {
  dedicatedInlineDestination, destinationReadOnly, matchesStyleWidth, newRuleKey, newRuleOptions, unresolvedDestination, resolveStyleDestination, ruleKey, stylexCondition, stylexKey, tailwindBreakpoint,
  tailwindScopeOptions, type DestinationContext,
} from '../../packages/overlay/src/react-editor/style-destinations.js';

const media = '@media (min-width: 48rem)';
const file = '/fixture/App.tsx';
const origin = 'http://localhost:4321';
const sources: StyleSources = {
  digest: 'before',
  tailwind: { available: true, version: 4, breakpoints: [{ name: 'lg', minWidth: 1024 }, { name: 'md', minWidth: 768 }],
    classes: [{ property: 'width', className: 'w-12', origin: 'literal', variants: [] },
      { property: 'color', className: 'lg:text-red-500', origin: 'literal', variants: ['lg'] }] },
  stylex: [{ variable: 'styles', key: 'card', order: 0, editable: true, conditional: false, dedicated: true, values: [
    { property: 'color', value: 'red', conditions: { [media]: 'blue', [media + ' > :hover']: 'green' } },
    { property: 'backgroundColor', value: { token: 'theme.surface' }, conditions: {} },
  ] }, { variable: 'styles', key: 'last', order: 1, editable: true, conditional: false,
    values: [{ property: 'color', value: 'black', conditions: {} }] }],
  cssModules: [], staticClasses: [], stylesheets: [], suggestedClass: { className: "app-card", moduleKey: "card" },
};
const css: CssDestination = {
  rule: { file: 'Card.scss', selector: '.card', media: null },
  source: { file: 'Card.scss', digest: 'css', declarations: { 'border-width': '$stroke', height: '20px' },
    readOnly: { 'border-width': 'Uses Sass variable $stroke.' } },
};

function routing(overrides: Partial<DestinationContext> = {}): DestinationContext {
  return { preferred: 'auto', width: 800, sources, rules: [css], inlineHas: () => false,
    cssHas: (destination, property) => destination.source.declarations[property] != null, ...overrides };
}

test('uses the largest minimum width, inclusive boundaries and base below the first breakpoint', () => {
  expect([767, 768, 1023, 1024].map(width => tailwindBreakpoint(sources, width)?.name)).toEqual([undefined, 'md', 'md', 'lg']);
  expect(matchesStyleWidth('@media (min-width: 40rem) and (max-width: 800px)', 800)).toBe(true);
  expect(matchesStyleWidth('@media (min-width: 40rem) and (max-width: 800px)', 801)).toBe(false);
  expect(matchesStyleWidth('(min-width: 600px) and (orientation: landscape)', 800)).toBe(false);
});

test('routes each authored property before the project default', () => {
  expect(['opacity', 'width', 'color', 'height', 'fontSize'].map(
    property => resolveStyleDestination(routing(), property)?.kind,
  )).toEqual(['tailwind', 'tailwind', 'stylex', 'css', 'tailwind']);
  expect(resolveStyleDestination(routing(), 'color')).toMatchObject({ source: { key: 'last' } });
  expect(resolveStyleDestination(routing({ width: 1024 }), 'color')).toMatchObject({ kind: 'tailwind', breakpoint: 'lg' });
  expect(destinationReadOnly(resolveStyleDestination(routing(), 'borderWidth'), 'borderWidth')).toContain('Sass variable');
  expect(destinationReadOnly(resolveStyleDestination(routing(), 'backgroundColor'), 'backgroundColor')).toContain('theme.surface');
});

test('Auto targets active important CSS after moving inline declarations', () => {
  const mobile: CssDestination = {
    rule: { ...css.rule, media: '(width <= 600px)', matchesViewport: true },
    source: { ...css.source, declarations: { width: '100px', height: '40px' }, important: ['height'] },
  };
  const context = routing({ width: 500, rules: [css, mobile], inlineHas: () => true });
  expect(resolveStyleDestination(context, 'width')).toEqual({ kind: 'tailwind', breakpoint: undefined, state: undefined });
  expect(resolveStyleDestination(context, 'height')).toEqual({ kind: 'css', destination: mobile });
  expect(resolveStyleDestination({ ...context, inlineImportant: () => true }, 'height')).toEqual({ kind: 'css', destination: mobile });
  const inactive = { ...mobile, rule: { ...mobile.rule, matchesViewport: undefined } };
  expect(resolveStyleDestination({ ...context, rules: [css, inactive], width: 800 }, 'height')).toEqual({ kind: 'css', destination: css });
});

test('matches StyleX media and only targets an authored CSS pseudo rule', () => {
  expect(stylexCondition(sources.stylex[0], 'color', 800, 'hover')).toEqual({ media, pseudo: ':hover' });
  expect(stylexCondition(sources.stylex[0], 'color', 767)).toEqual({});
  const hover = { ...css, rule: { ...css.rule, selector: '.card:hover' } };
  const context = routing({ preferred: ruleKey(css.rule), state: 'hover', rules: [css, hover] });
  expect(resolveStyleDestination(context, 'height')).toEqual({ kind: 'css', destination: hover });
  expect(destinationReadOnly(resolveStyleDestination({ ...context, rules: [css] }, 'height'), 'height', 'hover'))
    .toContain('No authored :hover rule');
});

const plainSources: StyleSources = { ...sources, stylex: [], tailwind: { ...sources.tailwind, available: false, classes: [] } };
const globalFile = 'index.scss';
const moduleFile = 'SessionBadge.module.scss';
const moduleCandidate = { file: moduleFile, module: true, binding: 'styles' };

test('creates a global class using the last usable stylesheet import and appends the selected state', () => {
  const context = routing({ state: 'focus-visible', rules: [], sources: { ...plainSources,
    stylesheets: [{ file: 'first.css', module: false }, { file: globalFile, module: false },
      { file: 'tailwind.css', module: false, reason: 'Generated' }],
  } });
  expect(resolveStyleDestination(context, 'opacity')).toEqual({
    kind: 'new-rule', file: globalFile, selector: '.app-card:focus-visible', className: 'app-card',
  });
});

test('uses an unstyled static class in the loaded global stylesheet and a module key for a classless layer', () => {
  const context = routing({ rules: [], stylesheets: [globalFile, moduleFile],
    sources: { ...plainSources, staticClasses: ['colophon'], stylesheets: [moduleCandidate] },
  });
  expect(resolveStyleDestination(context, 'opacity')).toEqual({
    kind: 'new-rule', file: globalFile, selector: '.colophon',
  });
  expect(resolveStyleDestination({ ...context, sources: { ...context.sources!, staticClasses: [],
    suggestedClass: { className: 'app-h1', moduleKey: 'h1' } } }, 'opacity')).toEqual({
    kind: 'new-rule', file: moduleFile, selector: '.h1', module: { binding: 'styles', key: 'h1' },
  });
  expect(resolveStyleDestination({ ...context, preferred: newRuleKey(moduleFile), state: 'hover' }, 'opacity')).toEqual({
    kind: 'new-rule', file: moduleFile, selector: '.card:hover', module: { binding: 'styles', key: 'card' },
  });
});

test('uses the last exact base rule for an element static class before creating a rule', () => {
  const last = { ...css, rule: { ...css.rule, selector: '.answer' } };
  const compound = { ...last, rule: { ...last.rule, selector: '.answer strong' } };
  const context = routing({ rules: [css, last, compound], sources: { ...plainSources, staticClasses: ['card', 'answer'] } });
  expect(resolveStyleDestination(context, 'opacity')).toEqual({ kind: 'css', destination: last });
});

test('lists usable stylesheet choices when Auto cannot pick and explains when no sheet is available', () => {
  const context = routing({ rules: [], sources: plainSources, stylesheets: ['one.css', 'two.scss', moduleFile] });
  expect(resolveStyleDestination(context, 'opacity')).toBeUndefined();
  expect(newRuleOptions(context).map(option => option.label)).toEqual(['New class in one.css', 'New class in two.scss']);
  expect(unresolvedDestination(context)).toBe('Choose a stylesheet for the new class.');
  expect(unresolvedDestination({ ...context, stylesheets: [moduleFile] })).toContain('Import a stylesheet');
});

function connect(owners: { source: string; name: string; props: object; root: boolean }[] = [], shared = false, inlineStyle?: string) {
  const win = new EventTarget();
  const sent: Record<string, any>[] = [];
  const posted: Record<string, any>[] = [];
  const socket = {
    readyState: 1, onopen: () => {}, onmessage: (_event: MessageEvent) => {},
    send: (value: string) => sent.push(JSON.parse(value)), close() {},
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('CSS', { supports: () => true });
  vi.stubGlobal('WebSocket', Object.assign(function () { return socket; }, { OPEN: 1 }));
  const contentWindow = { postMessage: (message: Record<string, any>) => posted.push(message) };
  const editor = createEditorSession({ token: 'fixture', previewUrl: origin, hosted: true }, new URL(origin) as unknown as Location);
  editor.attachFrame({ contentWindow } as unknown as HTMLIFrameElement);
  const stop = editor.start();
  const server = (data: object) => socket.onmessage({ data: JSON.stringify(data) } as MessageEvent);
  const preview = (data: object) => win.dispatchEvent(Object.assign(new Event('message'), { source: contentWindow, origin, data }));
  server({ type: 'authenticated' });
  preview({ type: 'glide:ready' });
  const layer = { id: file + ':1:7', instanceId: 'a', name: 'div', children: [] };
  preview({ type: 'glide:dom-tree', tree: shared ? [layer, { ...layer, instanceId: 'b' }] : [layer], rendered: true });
  preview({ type: 'glide:overlay', source: layer.id, instanceId: 'a', owners, computedStyles: { display: 'block', inlineStyle } });
  server({ type: 'tree', file, requestedFile: file, digest: 'before' });
  return { editor, stop, server, preview, sent, posted, target: editor.getSnapshot().selection! };
}

afterEach(() => vi.unstubAllGlobals());

test('reads stamped style sources, then sends per-property edits and keeps coupled edits on the first property', async () => {
  const f = connect();
  try {
    const inspected = f.editor.readStyleSources(f.target);
    const request = f.sent.at(-1)!;
    expect(request).toMatchObject({ type: 'inspect-style-sources', file, line: 1, column: 7, expectedDigest: 'before' });
    f.server({ type: 'style-sources', requestId: request.requestId, success: true, sources });
    const context = routing({ sources: await inspected });
    const tailwind = f.editor.writeDestinationStyles(f.target, { ...context, state: 'hover' }, { width: '32px', height: '64px' });
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('batch-edit'));
    const tailwindEdit = f.sent.at(-1)!;
    expect(tailwindEdit.edits[0].change).toEqual({ type: 'style', authoringRepresentation: 'tailwind', breakpoint: 'md',
      pseudoState: 'hover', value: { width: '32px', height: '64px' } });
    f.server({ type: 'status', success: true, transactionId: tailwindEdit.batchId });
    await tailwind;
    const stylex = f.editor.writeDestinationStyles(f.target, { ...context, state: 'hover', preferred: stylexKey(sources.stylex[0]) }, { color: 'purple' });
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('batch-edit'));
    const stylexEdit = f.sent.at(-1)!;
    expect(stylexEdit.edits[0].change).toEqual({ type: 'stylex', variable: 'styles', key: 'card', styles: { color: 'purple' },
      condition: { media, pseudo: ':hover' } });
    f.server({ type: 'status', success: true, transactionId: stylexEdit.batchId });
    await stylex;
    const writeCss = f.editor.writeDestinationStyles(f.target, context, { height: '24px' });
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('batch-edit'));
    const cssEdit = f.sent.at(-1)!;
    expect(cssEdit.edits[0]).toMatchObject({ file: 'Card.scss', expectedDigest: 'css',
      change: { type: 'css-rule', value: { selector: '.card', media: null, property: 'height', value: '24px' } } });
    f.server({ type: 'status', success: true, transactionId: cssEdit.batchId });
    await writeCss;
    const count = f.sent.length;
    await expect(f.editor.writeDestinationStyles(f.target, { ...context, preferred: 'auto', sources: undefined, rules: [], state: 'focus' }, { opacity: '0.4' }))
      .rejects.toThrow('Import a stylesheet');
    expect(f.sent).toHaveLength(count);
  } finally { f.stop(); }
});

test('cancels reads and ignores late style-source replies', async () => {
  const f = connect();
  try {
    const controller = new AbortController();
    const pending = f.editor.readStyleSources(f.target, controller.signal);
    const stale = f.sent.at(-1)!;
    controller.abort();
    await expect(pending).rejects.toThrow('canceled');
    const current = f.editor.readStyleSources(f.target);
    const request = f.sent.at(-1)!;
    f.server({ type: 'style-sources', requestId: stale.requestId, success: true, sources: { ...sources, digest: 'stale' } });
    f.server({ type: 'style-sources', requestId: request.requestId, success: true, sources });
    await expect(current).resolves.toEqual(sources);
  } finally { f.stop(); }
});

test('excludes preview-generated, server-generated and compiled module rules', async () => {
  const f = connect();
  try {
    const module = { file: 'Card.module.css', local: 'card', selector: '.card', editable: true, conditional: false, rules: [{ media: null }] };
    const read = f.editor.styleRules('a');
    const candidates = [css.rule, { ...css.rule, selector: '.tw', generated: true },
      { ...css.rule, selector: '.nativehash' }, { file: '/fixture/Card.module.css', selector: '._card_abc', media: null }];
    f.preview({ type: 'glide:inspector-rules-result', requestId: f.posted.at(-1)!.requestId, rules: candidates });
    const { rules } = await read;
    const result = f.editor.readAuthoredCssRules(rules, { ...sources, cssModules: [module] }, 800);
    const requests = f.sent.filter(message => message.type === 'inspect-css-rule');
    expect(requests.map(({ selector, file }) => [selector, file])).toEqual([
      ['.card', 'Card.scss'], ['.nativehash', 'Card.scss'], ['.card', 'Card.module.css'],
    ]);
    for (const { selector, requestId, file } of requests) {
      f.server({ type: 'inspector-style-source', requestId, ...(selector === '.nativehash'
        ? { error: 'GENERATED_RULE: Compiled CSS.' } : { styles: { ...css.source, file } }) });
    }
    expect((await result).map(({ rule }) => rule.file)).toEqual(['Card.scss', 'Card.module.css']);
  } finally { f.stop(); }
});

test('stages independent responsive and state edits, and preserves them in the review batch', async () => {
  const f = connect();
  try {
    f.editor.staged.setMode('staged');
    const context = routing({ preferred: 'tailwind' });
    await f.editor.writeDestinationStyles(f.target, context, { width: '32px' });
    await f.editor.writeDestinationStyles(f.target, { ...context, state: 'hover' }, { width: '48px' });
    await f.editor.writeDestinationStyles(f.target, { ...context, preferred: stylexKey(sources.stylex[0]) }, { color: 'purple' });
    expect(f.editor.inlineValues(f.target)).toEqual({});
    expect(f.editor.stagedTailwindValues(f.target, 'md', 'hover')).toEqual({ width: '48px' });
    expect(f.editor.staged.getSnapshot().count).toBe(3);
    expect(f.posted.some(message => message.type === 'glide:preview-style')).toBe(false);
    const review = f.editor.staged.review();
    const batch = f.sent.at(-1)!;
    expect(batch).toMatchObject({ type: 'preview-batch', edits: [
      { change: { type: 'style', breakpoint: 'md', value: { width: '32px' } } },
      { change: { type: 'style', breakpoint: 'md', pseudoState: 'hover', value: { width: '48px' } } },
      { change: { type: 'stylex', condition: { media }, styles: { color: 'purple' } } },
    ] });
    f.server({ type: 'source-preview', requestId: batch.requestId, success: true, files: [] });
    await review;
  } finally { f.stop(); }
});

test('a StyleX shorthand counts as authoring its longhand fields', async () => {
  const { resolveStyleDestination } = await import('../../packages/overlay/src/react-editor/style-destinations.js');
  const source = (key: string, order: number, values: { property: string; value: string | number }[]) =>
    ({ variable: 'styles', key, order, conditional: false, editable: true, values: values.map(value => ({ ...value, conditions: {} })) });
  const sources: any = { digest: 'x', tailwind: { available: false, version: null, breakpoints: [], classes: [] },
    stylex: [source('base', 0, [{ property: 'padding', value: 24 }]), source('accent', 1, [{ property: 'backgroundColor', value: 'pink' }])],
    cssModules: [] };
  const destination = resolveStyleDestination({ preferred: 'auto', width: 1200, sources, rules: [],
    inlineHas: () => false, inlineImportant: () => false, cssHas: () => false } as any, 'paddingTop');
  expect(destination).toMatchObject({ kind: 'stylex', source: { key: 'base' } });
});

test('defaults to the outermost forwarding usage, routes an active variant, and blocks a disabled scope', async () => {
  const outer = '/fixture/Page.tsx';
  const owner = '/fixture/Card.tsx';
  const f = connect([
    { source: owner + ':4:11', name: 'Button', props: { size: 'lg' }, root: true },
    { source: outer + ':9:5', name: 'Card', props: {}, root: true },
    { source: '/fixture/Layout.tsx:10:5', name: 'Panel', props: {}, root: true },
  ], true);
  try {
    const pending = f.editor.readStyleSources(f.target);
    const request = f.sent.at(-1)!;
    expect(request.owners[0]).toMatchObject({ file: owner, name: 'Button', line: 4, column: 11, props: { size: 'lg' } });
    f.server({ type: 'style-sources', requestId: request.requestId, success: true, sources: {
      ...sources, editScopes: { component: 'Button', usages: [
        { name: 'Button', file: owner, line: 4, column: 11, expectedDigest: 'inner' },
        { name: 'Card', file: outer, line: 9, column: 5, expectedDigest: 'outer' },
        { name: 'Panel', file: '/fixture/Layout.tsx', line: 10, column: 5, reason: '<Panel> does not forward className to this layer.' },
      ], variants: [{ group: 'size', option: 'lg', definition: 'buttonVariants', shared: true }] },
    } });
    const inspected = await pending;
    const options = tailwindScopeOptions(inspected);
    expect(options.map(option => option.label)).toEqual([
      'Every <Button>', 'This <Button> · Card.tsx:4', 'This <Card> · Page.tsx:9', 'This <Panel> · Layout.tsx:10',
      'Every <Button size="lg"> · Shared buttonVariants',
    ]);
    const context = routing({ sources: inspected, preferred: 'tailwind', state: 'hover' });
    const writeUsage = f.editor.writeDestinationStyles(f.target, context, { width: '32px' });
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('batch-edit'));
    const usage = f.sent.at(-1)!;
    expect(usage.edits[0]).toMatchObject({ file: outer, line: 9, column: 5, expectedDigest: 'outer',
      change: { type: 'style', value: { width: '32px' }, authoringRepresentation: 'tailwind', breakpoint: 'md', pseudoState: 'hover' } });
    f.server({ type: 'status', success: false, transactionId: usage.batchId, error: 'Simulated refusal' });
    await expect(writeUsage).rejects.toThrow('Simulated refusal');

    const count = f.sent.length;
    await expect(f.editor.writeDestinationStyles(f.target, { ...context, tailwindScope: options[3].value }, { height: '32px' }))
      .rejects.toThrow('does not forward className');
    expect(f.sent).toHaveLength(count);

    const variant = options[4].value;
    const writeVariant = f.editor.writeDestinationStyles(f.target, { ...context, tailwindScope: variant }, { height: '32px' });
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('batch-edit'));
    const edit = f.sent.at(-1)!;
    expect(edit.edits[0]).toMatchObject({ file, line: 1, column: 7, expectedDigest: 'before',
      change: { variant: { group: 'size', option: 'lg' }, breakpoint: 'md', pseudoState: 'hover' } });
    f.server({ type: 'status', success: false, transactionId: edit.batchId, error: 'Simulated refusal' });
    await expect(writeVariant).rejects.toThrow('Simulated refusal');

    f.editor.staged.setMode('staged');
    await f.editor.writeDestinationStyles(f.target, { ...context, tailwindScope: variant }, { height: '32px' });
    await f.editor.writeDestinationStyles(f.target, { ...context, tailwindScope: 'element' }, { height: '64px' });
    await f.editor.writeDestinationStyles(f.target, context, { width: '32px' });
    expect(f.editor.staged.getSnapshot().count).toBe(3);
    expect(f.editor.stagedTailwindValues(f.target, 'md', 'hover', inspected, variant)).toEqual({ height: '32px' });
    expect(f.editor.stagedTailwindValues(f.target, 'md', 'hover', inspected, 'element')).toEqual({ height: '64px' });
    expect(f.editor.stagedTailwindValues(f.target, 'md', 'hover', inspected)).toEqual({ width: '32px' });
  } finally { f.stop(); }
});


test('moves an overlapping shorthand and its longhand in one guarded batch', async () => {
  const f = connect([], false, 'padding: 4px; padding-right: 8px;');
  vi.stubGlobal('document', { createElement: () => ({ style: {
    setProperty(property: string) {
      const names = property === 'padding' ? ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'] : [property];
      Object.assign(this, names, { length: names.length });
    },
    getPropertyValue: () => '',
  } }) });
  try {
    const context = routing({ preferred: ruleKey(css.rule),
      sources: { ...sources, staticClasses: ['card'], dedicatedClasses: ['card'] } });
    const save = f.editor.writeDestinationStyles(f.target, context, { paddingTop: '12px' });
    const inspect = f.sent.at(-1)!;
    expect(inspect.type).toBe('inspect-inline-styles');
    f.server({ type: 'inspector-style-source', requestId: inspect.requestId, styles: {
      digest: 'before', declarations: { padding: '4px', paddingRight: '8px', color: 'red' },
    } });
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('batch-edit'));
    const batch = f.sent.at(-1)!;
    expect(batch.edits.map(({ change }: any) => change)).toEqual([
      { type: 'remove-style', value: ['padding', 'paddingRight'], removeEmptyAttribute: true },
      { type: 'css-rule', value: { selector: '.card', media: null, property: 'padding', value: '4px', moveToEnd: true } },
      { type: 'css-rule', value: { selector: '.card', media: null, property: 'padding-right', value: '8px', moveToEnd: true } },
      { type: 'css-rule', value: { selector: '.card', media: null, property: 'padding-top', value: '12px', moveToEnd: true } },
    ]);
    f.server({ type: 'status', success: true, transactionId: batch.batchId });
    await save;
  } finally { f.stop(); }
});

test('multi-select refuses the complete write if one layer needs a stylesheet choice', async () => {
  const f = connect();
  try {
    const a = { id: file + ':1:7', instanceId: 'a', name: 'div', children: [] };
    const b = { ...a, id: file + ':2:1', instanceId: 'b', name: 'span' };
    f.preview({ type: 'glide:dom-tree', tree: [a, b], rendered: true });
    f.preview({ type: 'glide:overlay', source: b.id, instanceId: 'b', isShift: true, computedStyles: { display: 'inline' } });
    const write = f.editor.writeSelectedStyles(['a', 'b'], { opacity: '0.5' });
    const refused = expect(write).rejects.toThrow('Cannot edit span. Choose a stylesheet for the new class.');
    await vi.waitFor(() => expect(f.sent.filter(message => message.type === 'inspect-inline-styles')).toHaveLength(2));
    for (const message of f.sent) {
      if (message.type === 'inspect-inline-styles') f.server({ type: 'inspector-style-source', requestId: message.requestId,
        styles: { digest: 'before', declarations: {} } });
      if (message.type === 'inspect-style-sources') f.server({ type: 'style-sources', requestId: message.requestId,
        sources: message.line === 1 ? sources : plainSources });
    }
    for (const message of f.posted.filter(message => message.type === 'glide:inspector-rules')) {
      f.preview({ type: 'glide:inspector-rules-result', requestId: message.requestId,
        rules: [], stylesheets: message.instanceId === 'a' ? [] : ['one.css', 'two.css'] });
    }
    await refused;
    expect(f.sent.some(message => message.type === 'batch-edit')).toBe(false);
  } finally { f.stop(); }
});


test('stages one module class and one rule creation across repeated edits to the same new rule', async () => {
  const f = connect();
  try {
    f.editor.staged.setMode('staged');
    const context = routing({ rules: [], sources: { ...plainSources, stylesheets: [moduleCandidate] } });
    for (const styles of [{ opacity: '0.4' }, { width: '12px' }, { opacity: '0.8' }]) {
      const stage = f.editor.writeDestinationStyles(f.target, context, styles);
      const inspect = f.sent.at(-1)!;
      expect(inspect).toMatchObject({ type: 'inspect-stylesheet', file: moduleFile });
      f.server({ type: 'inspector-style-source', requestId: inspect.requestId, styles: {
        file: '/fixture/' + moduleFile, digest: 'sheet-before', declarations: {},
      } });
      await stage;
    }

    const review = f.editor.staged.review();
    const batch = f.sent.at(-1)!;
    expect(batch).toMatchObject({ type: 'preview-batch', edits: [
      { change: { type: 'append-module-class', value: { binding: 'styles', key: 'card' } } },
      { change: { type: 'css-rule', value: { selector: '.card', createBase: true, property: 'opacity', value: '0.8' } } },
      { change: { type: 'css-rule', value: { selector: '.card', property: 'width', value: '12px' } } },
    ] });
    expect(batch.edits[2].change.value.createBase).toBeUndefined();
    expect(f.editor.newRuleValues(f.target, { kind: 'new-rule', file: moduleFile, selector: '.card' })).toEqual({
      opacity: '0.8', width: '12px',
    });
    f.server({ type: 'source-preview', requestId: batch.requestId, success: true, files: [] });
    await review;
  } finally { f.stop(); }
});

test.each([
  ['tailwind', 'instant'], ['tailwind', 'staged'], ['stylex', 'staged'],
  ['css media', 'instant'], ['css hover', 'staged'], ['new hover', 'staged'],
] as const)('moves inline padding to the base for %s edits in %s mode', async (kind, mode) => {
  const f = connect([], false, 'padding: 16px;');
  vi.stubGlobal('document', { createElement: () => ({ style: {
    setProperty(property: string) {
      const names = property === 'padding' ? ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'] : [property];
      Object.assign(this, names, { length: names.length });
    },
    getPropertyValue: () => '16px',
  } }) });
  try {
    f.editor.staged.setMode(mode);
    const rule = { ...css.rule, selector: kind === 'css hover' ? '.card:hover' : '.card',
      media: kind === 'css media' ? media : null };
    const context = routing({
      sources: kind.startsWith('css') ? { ...sources, staticClasses: ['card'], dedicatedClasses: ['card'] } : sources,
      preferred: kind === 'tailwind' ? 'tailwind' : kind === 'stylex' ? stylexKey(sources.stylex[0])
        : kind === 'new hover' ? newRuleKey(css.rule.file) : ruleKey(rule),
      rules: kind === 'new hover' ? [] : [{ ...css, rule }],
      stylesheets: [css.rule.file],
      state: kind === 'css hover' || kind === 'new hover' || kind === 'stylex' ? 'hover' : undefined,
    });
    const save = f.editor.writeDestinationStyles(f.target, context, { paddingLeft: '24px' });
    const reply = (styles?: object) => {
      const request = f.sent.at(-1)!;
      f.server({ type: 'inspector-style-source', requestId: request.requestId, ...(styles ? { styles }
        : { error: 'GENERATED_RULE: No authored rule matches this selector and scope.' }) });
    };
    reply({ digest: 'before', declarations: { padding: '16px' } });
    if (kind === 'new hover') {
      await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('inspect-stylesheet'));
      reply(css.source);
    }
    if (kind.startsWith('css') || kind === 'new hover') {
      await vi.waitFor(() => expect(f.sent.at(-1)).toMatchObject({
        type: 'inspect-css-rule', selector: kind === 'new hover' ? '.app-card' : '.card', media: null,
      }));
      reply(kind === 'css hover' ? css.source : undefined);
    }
    if (mode === 'staged') await save;
    const review = mode === 'staged' ? f.editor.staged.review() : undefined;
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe(mode === 'staged' ? 'preview-batch' : 'batch-edit'));
    const batch = f.sent.at(-1)!;
    const changes = batch.edits.map(({ change }: any) => change);
    expect(changes[0]).toMatchObject({ type: 'remove-style', value: ['padding'] });
    const base = { paddingTop: '16px', paddingRight: '16px', paddingBottom: '16px', paddingLeft: '16px' };
    if (kind === 'tailwind') {
      expect(changes.slice(1)).toMatchObject([
        { type: 'style', value: base }, { type: 'style', breakpoint: 'md', value: { paddingLeft: '24px' } },
      ]);
      expect(changes[1].breakpoint).toBeUndefined();
    } else if (kind === 'stylex') {
      expect(changes.slice(1)).toMatchObject([
        { type: 'stylex', condition: {}, styles: base },
        { type: 'stylex', condition: { pseudo: ':hover' }, styles: { paddingLeft: '24px' } },
      ]);
    } else {
      const selector = kind === 'new hover' ? '.app-card' : '.card';
      expect(changes.at(-2)).toEqual({ type: 'css-rule', value: {
        selector, media: null, property: 'padding', value: '16px', moveToEnd: true,
        ...(kind !== 'css hover' && { createBase: true }),
      } });
      expect(changes.at(-1)).toMatchObject({ type: 'css-rule', value: {
        selector: kind === 'new hover' ? selector + ':hover' : rule.selector,
        media: rule.media, property: 'padding-left', value: '24px',
      } });
    }
    if (mode === 'staged') f.server({ type: 'source-preview', requestId: batch.requestId, success: true, files: [] });
    else f.server({ type: 'status', success: true, transactionId: batch.batchId });
    await (review ?? save);
  } finally { f.stop(); }
});

test.each([[false, false], [true, false], [false, true], [true, true]])(
  'reserves distinct staged rule names and reuses each layer’s name (module: %s, occupied suffixes: %s)',
  async (module, occupied) => {
  const f = connect();
  try {
    const className = occupied ? 'app-div-2' : 'app-div';
    const moduleKey = occupied ? 'div2' : 'div';
    const name = module ? moduleKey : className;
    const second = module ? occupied ? 'div4' : 'div2' : occupied ? 'app-div-4' : 'app-div-2';
    const sheet = module ? moduleFile : 'site.css';
    const context = routing({ rules: [], sources: { ...plainSources,
      suggestedClass: { className, moduleKey, ...(occupied && {
        classAlternatives: ['app-div-4'], moduleAlternatives: ['div4'],
      }) },
      stylesheets: [module ? moduleCandidate : { file: sheet, module: false }],
    } });
    const a = { id: file + ':1:7', instanceId: 'a', name: 'div', children: [] };
    const b = { ...a, id: file + ':2:1', instanceId: 'b' };
    f.preview({ type: 'glide:dom-tree', tree: [a, b], rendered: true });
    f.editor.staged.setMode('staged');
    for (const [layer, styles] of [[a, { opacity: '0.4' }], [b, { opacity: '0.8' }], [b, { width: '12px' }]] as const) {
      f.preview({ type: 'glide:overlay', source: layer.id, instanceId: layer.instanceId, computedStyles: { display: 'block' } });
      const stage = f.editor.writeDestinationStyles(f.editor.getSnapshot().selection!, context, styles);
      const request = f.sent.at(-1)!;
      expect(request.type).toBe('inspect-stylesheet');
      f.server({ type: 'inspector-style-source', requestId: request.requestId, styles: {
        file: '/fixture/' + sheet, digest: 'sheet-before', declarations: {},
      } });
      await stage;
    }
    const resolve = resolveStyleDestination(context, 'opacity')!;
    if (resolve.kind !== 'new-rule') throw new Error('Expected a new rule.');
    expect(f.editor.newRuleValues(f.editor.getSnapshot().selection!, resolve)).toEqual({ opacity: '0.8', width: '12px' });
    const review = f.editor.staged.review();
    const batch = f.sent.at(-1)!;
    const edits = batch.edits as { change: any; line: number }[];
    expect(edits.filter(({ change }) => change.type === 'css-rule').map(({ change }) => change.value)).toMatchObject([
      { selector: '.' + name, property: 'opacity', value: '0.4', createBase: true },
      { selector: '.' + second, property: 'opacity', value: '0.8', createBase: true },
      { selector: '.' + second, property: 'width', value: '12px' },
    ]);
    expect(edits.filter(({ change }) => change.type.startsWith('append')).map(({ line, change }) =>
      [line, module ? change.value.key : change.value])).toEqual([[1, name], [2, second]]);
    f.server({ type: 'source-preview', requestId: batch.requestId, success: true, files: [] });
    await review;
  } finally { f.stop(); }
});

test('omits generated preview-loaded sheets from new-rule options and automatic structural routing', () => {
  const context = routing({ rules: [], sources: plainSources,
    stylesheets: ['/dist/site.css', '/assets/index-4f3a9c1b.css', '/.cache-preview/site.css', '/src/site.css'],
  });
  expect(newRuleOptions(context).map(option => option.label)).toEqual(['New class in site.css']);
  expect(resolveStyleDestination(context, 'opacity')).toMatchObject({ kind: 'new-rule', file: '/src/site.css' });
  expect(resolveStyleDestination({ ...context, stylesheets: context.stylesheets!.slice(0, 3) }, 'opacity')).toBeUndefined();
});

test.each([false, true])('migrates shared padding into a dedicated rule (scoped: %s) without changing the other layer', async scoped => {
  const f = connect([], false, 'padding: 16px;');
  vi.stubGlobal('document', { createElement: () => ({ style: { setProperty() {}, getPropertyValue: () => '' } }) });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'glide-dedicated-')));
  try {
    const code = '<main><div className="card" style={{ padding: 16 }}>A</div><div className="card">B</div></main>';
    const cssText = '.card { padding: 8px; } @media (min-width: 48rem) { .card { padding: 12px; } }  .app-div { opacity: 1; }';
    const jsxFile = path.join(root, 'App.tsx');
    const sheet = path.join(root, 'site.css');
    fs.writeFileSync(jsxFile, code);
    fs.writeFileSync(sheet, cssText);
    const service = new MutationService(root);
    const source = service.inspectStyleSources(jsxFile, { line: 1, column: 7, expectedDigest: contentDigest(code) });
    expect(source).toMatchObject({ staticClasses: ['card'], dedicatedClasses: [], stylesheets: [] });
    const rule = { file: sheet, selector: '.card', media: scoped ? '(min-width: 48rem)' : null };
    const destination = { rule, source: service.inspectCssRule(sheet, rule) };
    const write = f.editor.writeDestinationStyles(f.target, routing({
      sources: { ...source, digest: 'before', suggestedClass: { className: 'app-div', moduleKey: 'div' } },
      rules: [destination], preferred: ruleKey(rule), stylesheets: [sheet],
    }), { padding: '24px' });
    f.server({ type: 'inspector-style-source', requestId: f.sent.at(-1)?.requestId,
      styles: { digest: 'before', declarations: { padding: '16px' } } });
    await vi.waitFor(() => expect(f.sent.at(-1)).toMatchObject({ type: 'inspect-stylesheet', file: sheet }));
    f.server({ type: 'inspector-style-source', requestId: f.sent.at(-1)?.requestId, styles: service.inspectStylesheet(sheet) });
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('batch-edit'));
    const batch = f.sent.at(-1)!;
    const result = await service.execute('dedicated', batch.edits.map((edit: any, index: number) => ({
      ...edit, filePath: edit.file === file ? jsxFile : edit.file,
      expectedDigest: edit.file === file ? contentDigest(code) : edit.expectedDigest, operationId: String(index),
    })));
    f.server({ type: 'status', success: result.success, error: result.error, transactionId: batch.batchId });
    await write;
    const after = fs.readFileSync(jsxFile, 'utf8');
    expect(after).toContain('<div className="card app-div-2">A</div><div className="card">B</div>');
    const rules = postcss.parse(fs.readFileSync(sheet, 'utf8'));
    const padding = (classes: string[], width: number) => {
      const candidates: { specificity: number; value: string }[] = [];
      rules.walkRules(rule => {
        const selectors = rule.selector.split('.').slice(1);
        if (!selectors.every(name => classes.includes(name))) return;
        if (rule.parent?.type === 'atrule' && !matchesStyleWidth(rule.parent.params, width)) return;
        rule.walkDecls('padding', declaration => { candidates.push({ specificity: selectors.length, value: declaration.value }); });
      });
      return candidates.sort((a, b) => a.specificity - b.specificity).at(-1)?.value;
    };
    expect([padding(['card'], 600), padding(['card'], 800)]).toEqual(['8px', '12px']);
    expect([padding(['card', 'app-div-2'], 600), padding(['card', 'app-div-2'], 800)])
      .toEqual(scoped ? ['16px', '24px'] : ['24px', '24px']);
  } finally {
    f.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('allocates a free class in the preview-loaded stylesheet when the component imports no CSS', async () => {
  const f = connect();
  try {
    const write = f.editor.writeDestinationStyles(f.target, routing({ rules: [], stylesheets: ['site.css'],
      sources: { ...plainSources, suggestedClass: { className: 'app-div', moduleKey: 'div',
        classAlternatives: ['app-div-2', 'app-div-3'] } } }), { opacity: '0.4' });
    const request = f.sent.at(-1)!;
    expect(request).toMatchObject({ type: 'inspect-stylesheet', file: 'site.css' });
    f.server({ type: 'inspector-style-source', requestId: request.requestId,
      styles: { ...css.source, file: 'site.css', classNames: ['app-div', 'app-div-2'], declarations: {} } });
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('batch-edit'));
    const batch = f.sent.at(-1)!;
    expect(batch.edits.map(({ change }: any) => change)).toEqual([
      { type: 'append-class', value: 'app-div-3' },
      { type: 'css-rule', value: { selector: '.app-div-3', media: null, property: 'opacity', value: '0.4', createBase: true } },
    ]);
    f.server({ type: 'status', success: true, transactionId: batch.batchId });
    await write;
  } finally { f.stop(); }
});

test.each([false, true])('restores flow during a reorder with an authored translate override: %s', async authoredTranslate => {
  const f = connect([], false, 'position: fixed; translate: 10px;');
  vi.stubGlobal('document', { createElement: () => ({ style: { setProperty() {}, getPropertyValue: () => '' } }) });
  try {
    const a = { id: file + ':1:7', instanceId: 'a', name: 'div', children: [] };
    const b = { ...a, id: file + ':1:30', instanceId: 'b' };
    f.preview({ type: 'glide:dom-tree', tree: [a, b], rendered: true });
    const move = f.editor.prepareLayerMove('a')!;
    const reorder = f.editor.reorderLayer(move, 'b', 'after', { position: true, translate: true });
    const reply = (type: string, data: object) => {
      const request = f.sent.find(message => message.type === type)!;
      f.server({ type: type === 'inspect-style-sources' ? 'style-sources' : 'inspector-style-source',
        success: true, requestId: request.requestId, ...data });
    };
    await vi.waitFor(() => expect(f.sent.some(message => message.type === 'inspect-inline-styles')).toBe(true));
    reply('inspect-inline-styles', { styles: { digest: 'before', declarations: { position: 'fixed', translate: '10px' } } });
    await vi.waitFor(() => expect(f.posted.at(-1)?.type).toBe('glide:inspector-rules'));
    const rule = { ...css.rule, file: 'site.css' };
    reply('inspect-style-sources', { sources: { ...plainSources, staticClasses: ['card'], dedicatedClasses: [] } });
    f.preview({ type: 'glide:inspector-rules-result', requestId: f.posted.at(-1)?.requestId, rules: [rule], stylesheets: ['site.css'] });
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('inspect-css-rule'));
    reply('inspect-css-rule', { styles: { ...css.source, file: rule.file, readOnly: {}, declarations: { position: 'absolute', ...(authoredTranslate && { translate: '20px' }) } } });
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('inspect-stylesheet'));
    reply('inspect-stylesheet', { styles: { ...css.source, file: rule.file, declarations: {} } });
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('batch-edit'));
    const batch = f.sent.at(-1)!;
    expect(batch.edits.map(({ change }: any) => change)).toMatchObject([
      ...(authoredTranslate ? [{ type: 'remove-style', value: ['position', 'translate'] }]
        : [{ type: 'remove-style', value: ['translate'] }, { type: 'remove-style', value: ['position'] }]),
      { type: 'append-class', value: 'app-card' },
      { type: 'css-rule', value: { selector: '.app-card.card', property: 'position', value: 'static' } },
      ...(authoredTranslate ? [{ type: 'css-rule', value: { selector: '.app-card.card', property: 'translate', value: 'none' } }] : []),
      { type: 'reorder-sibling', position: 'after' },
    ]);
    f.server({ type: 'status', success: true, transactionId: batch.batchId });
    await reorder;
  } finally { f.stop(); }
});

test('uses the attached module class in a shared module compound and never qualifies it with a global class', () => {
  const moduleSources = { ...plainSources, staticClasses: ['global'],
    stylesheets: [moduleCandidate], cssModules: [{ file: moduleFile, selector: '.card', local: 'card',
      conditional: false, editable: true, rules: [] }],
    suggestedClass: { className: 'app-div', moduleKey: 'div' },
  };
  const rule = { ...css.rule, file: moduleFile, media: '(min-width: 48rem)', selector: '.card:hover' };
  const destination = { kind: 'css' as const, destination: { rule, source: css.source } };
  const context = routing({ sources: moduleSources, rules: [destination.destination] });
  expect(dedicatedInlineDestination(context, destination)).toMatchObject({
    kind: 'new-rule', selector: '.div.card:hover', media: rule.media,
    module: { binding: moduleCandidate.binding, key: 'div' },
  });
  expect(dedicatedInlineDestination(context, { ...destination, destination: {
    ...destination.destination, rule: { ...rule, selector: '.global:hover' },
  } })).toMatchObject({ kind: 'new-rule', selector: '.div:hover' });
});

test('routes a shared StyleX key to a dedicated CSS rule at the same breakpoint and state', () => {
  const shared = { ...sources.stylex[0], dedicated: false };
  const context = routing({ stylesheets: ['site.css'], rules: [], state: 'hover',
    sources: { ...plainSources, stylex: [shared] } });
  expect(dedicatedInlineDestination(context, {
    kind: 'stylex', source: shared, condition: { media, pseudo: ':hover' },
  })).toMatchObject({ kind: 'new-rule', className: 'app-card', selector: '.app-card:hover', media: '(min-width: 48rem)' });
});

test('uses a dedicated stylesheet rule when migrating from a shared Tailwind variant', () => {
  const variant = { group: 'size', option: 'large', definition: 'variants', shared: true };
  const context = routing({ rules: [], stylesheets: ['site.css'],
    sources: { ...sources, editScopes: { component: 'Card', usages: [], variants: [variant] } },
    tailwindScope: JSON.stringify(['variant', variant.definition, variant.group, variant.option]),
  });
  expect(dedicatedInlineDestination(context, { kind: 'tailwind', breakpoint: 'md', state: 'hover' })).toMatchObject({
    kind: 'new-rule', selector: '.app-card:hover', media: '(min-width: 768px)',
  });
});

test.each([
  { selector: '#app .card', refuses: 'A more specific rule' },
  { selector: '.card', refuses: undefined },
  { selector: '.card', important: true, refuses: 'An important rule' },
  { selector: 'main :where(#app).card', refuses: undefined },
  { selector: ':is(#app, main) .card', refuses: 'A more specific rule' },
  { selector: '.card, #hero', matchedSelectors: ['.card'], sameSheet: true, refuses: undefined },
  { selector: '.card, #hero', matchedSelectors: ['.card', '#hero'], sameSheet: true, refuses: 'A more specific rule' },
  { selector: '.card, #hero', sameSheet: true, refuses: 'A more specific rule' },
  { selector: '.card[hidden]', later: true, refuses: 'An equally specific rule' },
  { selector: '.card[hidden]', later: false, refuses: undefined },
  { selector: '.card[hidden]', sameSheet: true, later: true, refuses: 'An equally specific rule' },
  { selector: '.card[hidden]', sameSheet: true, later: false, refuses: undefined },
])('checks $selector (matched $matchedSelectors, important $important, same sheet $sameSheet, later $later) before removing inline width', async ({
  selector, important, refuses, later, sameSheet, matchedSelectors,
}) => {
  const f = connect([], false, 'width: 100px');
  vi.stubGlobal('document', { createElement: () => ({ style: { setProperty() {}, getPropertyValue: () => '' } }) });
  try {
    const base: CssDestination = { rule: { file: 'site.css', selector: '.card', media: null },
      source: { file: 'site.css', digest: 'css', declarations: {} } };
    const rule = { ...base.rule, file: sameSheet ? base.rule.file : 'competing.css', selector, matchedSelectors };
    const competing: CssDestination = {
      rule: { ...rule, ...(sameSheet && later && { media: '(width >= 600px)', matchesViewport: true }) },
      source: { file: rule.file, digest: 'other', declarations: { width: '80px' },
        important: important ? ['width'] : [], ruleOffset: later ? 80 : 20 },
    };
    const stylesheets = sameSheet ? [rule.file] : later ? [base.rule.file, rule.file] : [rule.file, base.rule.file];
    const save = f.editor.writeDestinationStyles(f.target, routing({
      preferred: ruleKey(base.rule), rules: [base, competing], stylesheets,
      sources: { ...plainSources, staticClasses: ['card'], dedicatedClasses: [] },
    }), { width: '120px' });
    // Attach the refusal assertion before replying to asynchronous inspector requests.
    const result = save.catch((error: unknown) => error);
    f.server({ type: 'inspector-style-source', requestId: f.sent.at(-1)?.requestId,
      styles: { digest: 'before', declarations: { width: '100px' } } });
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('inspect-stylesheet'));
    f.server({ type: 'inspector-style-source', requestId: f.sent.at(-1)?.requestId,
      styles: { ...base.source, insertionOffsets: { base: 40, media: [] } } });
    if (refuses) {
      expect(await result).toEqual(expect.objectContaining({ message: expect.stringContaining(refuses + ' (' + selector + ')') }));
      expect(f.sent.filter(message => ['batch-edit', 'preview-batch', 'edit'].includes(message.type))).toEqual([]);
      return;
    }
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('batch-edit'));
    const batch = f.sent.at(-1)!;
    expect(batch.edits.map(({ change }: any) => change)).toMatchObject([
      { type: 'remove-style', value: ['width'] },
      { type: 'append-class', value: 'app-card' },
      { type: 'css-rule', value: { selector: '.app-card.card', property: 'width', value: '120px' } },
    ]);
    f.server({ type: 'status', success: true, transactionId: batch.batchId });
    await save;
  } finally { f.stop(); }
});

test.each([
  { scenario: 'unmatched ID arm', module: false, hero: false },
  { scenario: 'matched ID arm', module: false, hero: true },
  { scenario: 'unmapped compiled module descendant', module: true, hero: false },
  { scenario: 'equally specific module rule with unknown source order', module: true, hero: false, opaque: true },
])('Move inline styles checks the cascade for $scenario', async ({ module, hero, opaque }) => {
  const f = connect([], false, 'width: 100px');
  vi.stubGlobal('Element', class {});
  vi.stubGlobal('document', { createElement: () => ({ style: { setProperty() {}, getPropertyValue: () => '' } }) });
  try {
    const sheet = module ? 'Card.module.css' : 'site.css';
    const base = { file: sheet, selector: opaque ? '.dedicated.card' : '.card', media: null };
    const competitor = module ? (opaque ? '.x .y' : '._featured_hash ._card_hash') : '.card:where(.card, #nested), #hero';
    const selectors = module ? [opaque ? '.z.y' : '._card_hash', competitor] : [competitor, '.card'];
    const win = {
      location: new URL(origin),
      document: { styleSheets: [{ href: origin + '/' + sheet, cssRules: selectors.map(selectorText => ({
        type: 1, selectorText, style: Object.assign(selectorText === competitor ? ['width'] : [], { getPropertyPriority: () => '' }),
      })) }] },
    } as unknown as Window;
    const element = { matches: (selector: string) => selector !== '#hero' || hero } as Element;
    const rules = inspectorRules(win, element);
    if (!module) expect(rules[0].matchedSelectors).toEqual([
      '.card:where(.card, #nested)', ...(hero ? ['#hero'] : []),
    ]);
    const migration = f.editor.previewInlineMigration(f.target, {
      file, digest: 'before', declarations: { width: '100px' },
    }, { kind: 'existing', rule: base }, ['width']);
    const outcome = migration.catch((error: unknown) => error);
    f.server({ type: 'style-sources', requestId: f.sent.at(-1)?.requestId, sources: { ...plainSources,
      staticClasses: module ? [] : ['card'], dedicatedClasses: module ? [opaque ? 'dedicated' : 'card'] : [],
      stylesheets: [{ file: sheet, module, ...(module && { binding: 'styles' }) }],
      cssModules: module ? [{ file: sheet, local: 'card', selector: '.card', editable: true,
        conditional: false, rules: [{ media: null, selector: base.selector }] },
      ...(opaque ? [{ file: sheet, local: 'dedicated', selector: '.dedicated', editable: true,
        conditional: false, rules: [] }] : [])] : [],
    } });
    f.preview({ type: 'glide:inspector-rules-result', requestId: f.posted.at(-1)?.requestId, rules, stylesheets: [sheet] });
    const replyToRule = ({ requestId, selector }: Record<string, any>) => {
      f.server({ type: 'inspector-style-source', requestId, styles: {
        file: sheet, digest: 'css', declarations: selector === competitor ? { width: '80px' } : {},
        ruleOffset: selector === competitor ? 0 : 80,
      } });
    };
    const count = module ? 1 : 2;
    const reads = () => f.sent.filter(message => message.type === 'inspect-css-rule');
    await vi.waitFor(() => expect(reads()).toHaveLength(count));
    expect(reads().map(read => read.selector)).toEqual(module ? [base.selector] : [competitor, '.card']);
    reads().forEach(replyToRule);
    await vi.waitFor(() => expect(reads()).toHaveLength(count + 1));
    replyToRule(reads().at(-1)!);
    if (!module) {
      await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('inspect-stylesheet'));
      f.server({ type: 'inspector-style-source', requestId: f.sent.at(-1)?.requestId, styles: {
        file: sheet, digest: 'css', declarations: {}, insertionOffsets: { base: 120, media: [] },
      } });
    }
    if (hero || module) {
      expect(await outcome).toEqual(expect.objectContaining({ message: (opaque ? 'An equally specific rule (' : 'A more specific rule (')
        + competitor + ') would override this value. Choose that rule in Edit styles in.' }));
      expect(f.sent.some(message => message.type === 'preview-batch')).toBe(false);
    } else {
      await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('preview-batch'));
      const batch = f.sent.at(-1)!;
      expect(batch.edits.map(({ change }: any) => change)).toMatchObject([
        { type: 'css-rule', value: { selector: '.app-card.card', property: 'width', value: '100px' } },
        { type: 'append-class', value: 'app-card' },
        { type: 'remove-style', value: ['width'] },
      ]);
      f.server({ type: 'source-preview', requestId: batch.requestId, success: true, files: [] });
      await migration;
    }
  } finally { f.stop(); }
});

test.each([false, true])('moves a shared absolutely positioned layer into a stack with one undo (blocked: %s)', async blocked => {
  const f = connect();
  vi.stubGlobal('document', { createElement: () => ({ style: { setProperty() {}, getPropertyValue: () => '' } }) });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'glide-flow-')));
  try {
    const code = '<main><div className="card">A</div><div className="card">B</div><section className="stack" /></main>';
    const selector = blocked ? '#app .card' : '.card';
    const cssText = selector + ' { position: absolute; }\n.stack { display: flex; }';
    const jsxFile = path.join(root, 'App.tsx');
    const sheet = path.join(root, 'site.css');
    fs.writeFileSync(jsxFile, code);
    fs.writeFileSync(sheet, cssText);
    const store = new HistoryStore();
    const service = new MutationService(root, { onPersist: diffs => store.push({ description: 'Move layer', diffs }) });
    const layer = (instanceId: string, column: number, name: string) => ({
      id: file + ':1:' + column, instanceId, name, children: [],
    });
    f.preview({ type: 'glide:dom-tree', rendered: true, tree: [{ ...layer('main', 1, 'main'),
      children: [layer('a', 7, 'div'), layer('b', code.lastIndexOf('<div') + 1, 'div'),
        layer('stack', code.indexOf('<section') + 1, 'section')],
    }] });
    const move = f.editor.reorderLayer(f.editor.prepareLayerMove('a')!, 'stack', 'inside', { position: true, translate: false });
    await vi.waitFor(() => expect(f.posted.at(-1)?.type).toBe('glide:inspector-rules'));
    const rule = { file: sheet, selector, media: null };
    const source = service.inspectStyleSources(jsxFile, { line: 1, column: 7, expectedDigest: contentDigest(code) });
    f.server({ type: 'style-sources', requestId: f.sent.at(-1)?.requestId, sources: { ...source, digest: 'before' } });
    f.preview({ type: 'glide:inspector-rules-result', requestId: f.posted.at(-1)?.requestId, rules: [rule], stylesheets: [sheet] });
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('inspect-css-rule'));
    f.server({ type: 'inspector-style-source', requestId: f.sent.at(-1)?.requestId, styles: service.inspectCssRule(sheet, rule) });
    await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('inspect-stylesheet'));
    f.server({ type: 'inspector-style-source', requestId: f.sent.at(-1)?.requestId, styles: service.inspectStylesheet(sheet) });
    if (blocked) {
      await move;
      expect(f.editor.getSnapshot().actionError).toContain('A more specific rule (#app .card)');
      expect(f.sent.some(message => message.type === 'batch-edit')).toBe(false);
    } else {
      await vi.waitFor(() => expect(f.sent.at(-1)?.type).toBe('batch-edit'));
      const batch = f.sent.at(-1)!;
      const result = await service.execute('move', batch.edits.map((edit: any, index: number) => ({
        ...edit, filePath: edit.file === file ? jsxFile : edit.file,
        expectedDigest: edit.file === file ? contentDigest(code) : edit.expectedDigest, operationId: String(index),
        change: edit.change.type === 'reparent'
          ? { ...edit.change, parentId: edit.change.parentId.replace(file, jsxFile) } : edit.change,
      })));
      f.server({ type: 'status', success: result.success, error: result.error, transactionId: batch.batchId });
      await move;
      expect(result, result.error).toMatchObject({ success: true });
      expect(fs.readFileSync(jsxFile, 'utf8')).toMatch(
        /<div className="card">B<\/div>\s*<section className="stack">\s*<div className="card div">A<\/div>/);
      const written = fs.readFileSync(sheet, 'utf8');
      expect(written).toContain(cssText);
      expect(written).toMatch(/\.div\.card\s*\{\s*position:\s*static/);
      expect(store.getState().currentIndex).toBe(0);
      expect(await service.restoreHistory('undo-move', store, 'undo')).toMatchObject({ success: true });
    }
    expect(store.getState().currentIndex).toBe(-1);
    expect(fs.readFileSync(jsxFile, 'utf8')).toBe(code);
    expect(fs.readFileSync(sheet, 'utf8')).toBe(cssText);
  } finally {
    f.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('names new-rule stylesheets by file name, adding folders only when names collide', async () => {
  const { stylesheetLabel } = await import('../../packages/overlay/src/react-editor/style-destinations.js');
  expect(stylesheetLabel('/Users/me/app/src/index.scss', ['/Users/me/app/src/index.scss', 'src/Badge.module.scss'])).toBe('index.scss');
  expect(stylesheetLabel('src/a/theme.css', ['src/a/theme.css', 'src/b/theme.css'])).toBe('a/theme.css');
  expect(stylesheetLabel('C:\\app\\src\\site.css')).toBe('site.css');
});
