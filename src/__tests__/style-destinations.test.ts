import { afterEach, expect, test, vi } from 'vitest';
import type { StyleSources } from '../../packages/core/src/style-sources.js';
import { createEditorSession } from '../../packages/overlay/src/react-editor/session.js';
import type { CssDestination } from '../../packages/overlay/src/react-editor/editor-model.js';
import {
  destinationReadOnly, matchesStyleWidth, resolveStyleDestination, ruleKey, stylexCondition, stylexKey, tailwindBreakpoint,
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
  stylex: [{ variable: 'styles', key: 'card', order: 0, editable: true, conditional: false, values: [
    { property: 'color', value: 'red', conditions: { [media]: 'blue', [media + ' > :hover']: 'green' } },
    { property: 'backgroundColor', value: { token: 'theme.surface' }, conditions: {} },
  ] }, { variable: 'styles', key: 'last', order: 1, editable: true, conditional: false,
    values: [{ property: 'color', value: 'black', conditions: {} }] }],
  cssModules: [],
};
const css: CssDestination = {
  rule: { file: 'Card.scss', selector: '.card', media: null },
  source: { file: 'Card.scss', digest: 'css', declarations: { 'border-width': '$stroke', height: '20px' },
    readOnly: { 'border-width': 'Uses Sass variable $stroke.' } },
};

function routing(overrides: Partial<DestinationContext> = {}): DestinationContext {
  return { preferred: 'auto', width: 800, sources, rules: [css], inlineHas: property => property === 'opacity',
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
  )).toEqual(['inline', 'tailwind', 'stylex', 'css', 'tailwind']);
  expect(resolveStyleDestination(routing(), 'color')).toMatchObject({ source: { key: 'last' } });
  expect(resolveStyleDestination(routing({ width: 1024 }), 'color')).toMatchObject({ kind: 'tailwind', breakpoint: 'lg' });
  expect(destinationReadOnly(resolveStyleDestination(routing(), 'borderWidth'), 'borderWidth')).toContain('Sass variable');
  expect(destinationReadOnly(resolveStyleDestination(routing(), 'backgroundColor'), 'backgroundColor')).toContain('theme.surface');
});

test('Auto honors active CSS importance and inline priority per property', () => {
  const mobile: CssDestination = {
    rule: { ...css.rule, media: '(width <= 600px)', matchesViewport: true },
    source: { ...css.source, declarations: { width: '100px', height: '40px' }, important: ['height'] },
  };
  const context = routing({ width: 500, rules: [css, mobile], inlineHas: () => true });
  expect(resolveStyleDestination(context, 'width')).toEqual({ kind: 'inline' });
  expect(resolveStyleDestination(context, 'height')).toEqual({ kind: 'css', destination: mobile });
  expect(resolveStyleDestination({ ...context, inlineImportant: () => true }, 'height')).toEqual({ kind: 'inline' });
  const inactive = { ...mobile, rule: { ...mobile.rule, matchesViewport: undefined } };
  expect(resolveStyleDestination({ ...context, rules: [css, inactive], width: 800 }, 'height')).toEqual({ kind: 'inline' });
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

function connect(owners: { source: string; name: string; props: object; root: boolean }[] = [], shared = false) {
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
  preview({ type: 'glide:overlay', source: layer.id, instanceId: 'a', owners, computedStyles: { display: 'block' } });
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
    const inline = f.editor.writeDestinationStyles(f.target, context, { opacity: '0.8' });
    const inlineEdit = f.sent.at(-1)!;
    expect(inlineEdit.edits[0].change).toEqual({ type: 'style', authoringRepresentation: 'inline', value: { opacity: '0.8' } });
    f.server({ type: 'status', success: true, transactionId: inlineEdit.batchId });
    await inline;
    const tailwind = f.editor.writeDestinationStyles(f.target, { ...context, state: 'hover' }, { width: '32px', height: '64px' });
    const tailwindEdit = f.sent.at(-1)!;
    expect(tailwindEdit.edits[0].change).toEqual({ type: 'style', authoringRepresentation: 'tailwind', breakpoint: 'md',
      pseudoState: 'hover', value: { width: '32px', height: '64px' } });
    f.server({ type: 'status', success: true, transactionId: tailwindEdit.batchId });
    await tailwind;
    const stylex = f.editor.writeDestinationStyles(f.target, { ...context, state: 'hover', preferred: stylexKey(sources.stylex[0]) }, { color: 'purple' });
    const stylexEdit = f.sent.at(-1)!;
    expect(stylexEdit.edits[0].change).toEqual({ type: 'stylex', variable: 'styles', key: 'card', styles: { color: 'purple' },
      condition: { media, pseudo: ':hover' } });
    f.server({ type: 'status', success: true, transactionId: stylexEdit.batchId });
    await stylex;
    const writeCss = f.editor.writeDestinationStyles(f.target, context, { height: '24px' });
    const cssEdit = f.sent.at(-1)!;
    expect(cssEdit.edits[0]).toMatchObject({ file: 'Card.scss', expectedDigest: 'css',
      change: { type: 'css-rule', value: { selector: '.card', media: null, property: 'height', value: '24px' } } });
    f.server({ type: 'status', success: true, transactionId: cssEdit.batchId });
    await writeCss;
    const count = f.sent.length;
    await expect(f.editor.writeDestinationStyles(f.target, { ...context, state: 'focus' }, { opacity: '0.4' }))
      .rejects.toThrow('Inline styles cannot target :focus');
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
