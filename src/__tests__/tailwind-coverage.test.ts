import { afterEach, describe, expect, test } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defaultTailwindTheme, loadTailwindTheme } from '@srivarsank/core';
import { tailwindClassProperties, updateClassString } from '../../packages/ast-writer/src/writer.js';
import { transformTemplateBatch } from '../../packages/server/src/template-mutations.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

function project(files: Record<string, string>) {
  const root = mkdtempSync(path.join(tmpdir(), 'glide-tailwind-coverage-'));
  roots.push(root);
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  return loadTailwindTheme(root);
}

describe('Tailwind property authoring', () => {
  test.each([
    ['display', 'inline-flex', 'none', 'hidden'],
    ['flexDirection', 'flex-row', 'column-reverse', 'flex-col-reverse'],
    ['flexWrap', 'flex-wrap', 'wrap-reverse', 'flex-wrap-reverse'],
    ['justifyContent', 'justify-center', 'space-between', 'justify-between'],
    ['justifyContent', 'justify-end', 'start', '[justify-content:start]'],
    ['alignItems', 'items-center', 'baseline', 'items-baseline'],
    ['alignSelf', 'self-center', 'auto', 'self-auto'],
    ['flexGrow', 'grow', '0', 'grow-0'],
    ['flexShrink', 'shrink-0', '2', 'shrink-[2]'],
    ['flexBasis', 'basis-auto', '25%', 'basis-[25%]'],
    ['rowGap', 'gap-y-2', '12px', 'gap-y-3'],
    ['columnGap', 'gap-x-2', '20px', 'gap-x-5'],
    ['gridTemplateColumns', 'grid-cols-2', 'repeat(3, minmax(0, 1fr))', 'grid-cols-3'],
    ['gridTemplateRows', 'grid-rows-3', 'auto 1fr', 'grid-rows-[auto_1fr]'],
    ['gridAutoFlow', 'grid-flow-row', 'column dense', 'grid-flow-col-dense'],
    ['minWidth', 'min-w-0', '200px', 'min-w-[200px]'],
    ['maxWidth', 'max-w-[200px]', 'none', 'max-w-none'],
    ['minHeight', 'min-h-0', '24px', 'min-h-6'],
    ['maxHeight', 'max-h-0', '50vh', 'max-h-[50vh]'],
    ['overflow', 'overflow-hidden', 'clip', 'overflow-clip'],
    ['fontFamily', 'font-sans', '"Open Sans", sans-serif', "font-[family-name:'Open_Sans',_sans-serif]"],
    ['fontWeight', 'font-bold', '615', 'font-[615]'],
    ['fontStyle', 'not-italic', 'oblique', '[font-style:oblique]'],
    ['textDecorationLine', 'line-through', 'underline', 'underline'],
    ['lineHeight', 'leading-loose', '1.25', 'leading-tight'],
    ['letterSpacing', 'tracking-tight', '0.125em', 'tracking-[0.125em]'],
    ['textAlign', 'text-right', 'center', 'text-center'],
    ['boxShadow', 'shadow-md', '0 2px 6px rgb(0 0 0 / 12%)', 'shadow-[0_2px_6px_rgb(0_0_0_/_12%)]'],
    ['backgroundImage', 'bg-gradient-to-r', 'linear-gradient(to right, #fff, #000)', 'bg-[linear-gradient(to_right,_#fff,_#000)]'],
    ['borderStyle', 'border-solid', 'double', 'border-double'],
    ['borderWidth', 'border', '3.5px', 'border-[3.5px]'],
    ['borderRadius', 'rounded', '13px', 'rounded-[13px]'],
    ['borderTopLeftRadius', 'rounded-tl', '13px', 'rounded-tl-[13px]'],
    ['borderTopRightRadius', 'rounded-tr-none', '13px', 'rounded-tr-[13px]'],
    ['borderBottomRightRadius', 'rounded-br-md', '13px', 'rounded-br-[13px]'],
    ['borderBottomLeftRadius', 'rounded-bl-lg', '13px', 'rounded-bl-[13px]'],
    ['translate', '[translate:none]', '1px 20%', '[translate:1px_20%]'],
    ['top', 'top-4', '12%', 'top-[12%]'],
    ['right', 'right-4', 'auto', 'right-auto'],
    ['bottom', 'bottom-4', '-8px', '-bottom-2'],
    ['left', 'left-4', 'calc(100% - 1rem)', 'left-[calc(100%_-_1rem)]'],
  ])('%s round trips a named or arbitrary utility', (property, previous, value, next) => {
    expect(updateClassString('custom ' + previous, property, value)).toBe('custom ' + next);
    const code = '<div className={classes} />';
    expect(tailwindClassProperties(code.replace('{classes}', '{' + JSON.stringify(next) + '}'), 1, 1))
      .toContainEqual({ property, className: next, variants: [], origin: 'expression' });
  });

  test('does not replace unrelated, unrecognized or differently scoped utilities', () => {
    const input = 'border-dotted border-4 border-red-500 border-widget border-t-2 hover:border-8 md:hover:border-2';
    expect(updateClassString(input, 'borderWidth', '7px', 'md', 'hover'))
      .toBe('border-dotted border-4 border-red-500 border-widget border-t-2 hover:border-8 md:hover:border-[7px]');
    expect(updateClassString('flex flex-1 flex-row flex-widget', 'flexDirection', 'row-reverse'))
      .toBe('flex flex-1 flex-widget flex-row-reverse');
    expect(updateClassString('font-sans font-bold font-widget', 'fontWeight', '300'))
      .toBe('font-sans font-widget font-light');
    expect(updateClassString('text-sm/6 text-red-500 text-center', 'fontSize', '21px'))
      .toBe('text-red-500 text-center text-[21px]/6');
    expect(updateClassString('shadow-md shadow-red-500 bg-cover bg-red-500', 'boxShadow', 'none'))
      .toBe('shadow-red-500 bg-cover bg-red-500 shadow-none');
    expect(updateClassString('!min-w-0 min-w-widget', 'minWidth', '200px'))
      .toBe('min-w-widget !min-w-[200px]');
  });

  test('uses v4 theme tokens for exact values and preserves URL underscores', () => {
    const theme = project({ 'src/main.css': `@theme {
      --font-display: "Open Sans", sans-serif;
      --font-weight-book: 425;
      --radius-panel: 13px;
      --shadow-panel: 0 2px 6px #000;
      --spacing-toolbar: 57px;
    }` });
    const change = (property: string, value: string) => updateClassString('', property, value, undefined, undefined, theme);
    expect(change('fontFamily', '"Open Sans",sans-serif')).toBe('font-display');
    expect(change('fontWeight', '425')).toBe('font-book');
    expect(change('borderTopLeftRadius', '13px')).toBe('rounded-tl-panel');
    expect(change('boxShadow', '0 2px 6px #000')).toBe('shadow-panel');
    expect(change('minHeight', '57px')).toBe('min-h-toolbar');
    expect(change('backgroundImage', 'url(/image_file.png)')).toBe('bg-[url(/image_file.png)]');
  });

  test('uses resolved v3 font and property scales', () => {
    const theme = project({
      'node_modules/tailwindcss/package.json': '{"name":"tailwindcss","version":"3.4.17"}',
      'node_modules/tailwindcss/resolveConfig.js': `module.exports = () => ({theme: {
        fontFamily: { display: ['"Open Sans"', 'sans-serif'] },
        minWidth: { card: '200px', full: '90%' },
        gridTemplateRows: { 2: 'auto 1fr' },
      }});`,
    });
    const change = (property: string, value: string) => updateClassString('', property, value, undefined, undefined, theme);
    expect(change('fontFamily', '"Open Sans", sans-serif')).toBe('font-display');
    expect(change('minWidth', '200px')).toBe('min-w-card');
    expect(change('minWidth', '100%')).toBe('min-w-[100%]');
    expect(change('gridTemplateRows', '2')).toBe('grid-rows-[repeat(2,minmax(0,1fr))]');
    expect(change('gridTemplateRows', 'auto 1fr')).toBe('grid-rows-2');
  });

  test.each([
    ['display', 'made-up'], ['paddingTop', 'auto'], ['left', ''], ['fontWeight', '1100'],
    ['gridTemplateRows', '2.5'], ['overflow', 'x'], ['translate', '10px 20px 30px 40px'],
    ['backgroundImage', 'linear-gradient(to right, red'], ['color', 'red; width: 100px'],
    ['unmapped', '7px'],
  ])('refuses unrepresentable %s values', (property, value) => {
    expect(() => updateClassString('unknown', property, value)).toThrow(/UNSUPPORTED_OPERATION:.*(?:value|rule)/);
  });

  test('refuses edits whose retained utilities can override the exact value', () => {
    expect(() => updateClassString('overflow-x-auto', 'overflow', 'hidden')).toThrow('overflow-x-auto');
    expect(() => updateClassString('translate-x-4', 'translate', '2px 3px')).toThrow('translate-x-4');
  });
});

test('enumerates JSX class origins and variants at the requested location', () => {
  const source = [
    'const recipe = cva("flex rounded", { variants: { size: { lg: "min-w-4" } },',
    '  compoundVariants: [{ size: "lg", class: "leading-tight" }] });',
    'const element = <div className={cn(recipe({ size }), "md:hover:grid-cols-3 font-bold",',
    '  enabled && "underline", clsx({ "overflow-hidden": enabled }), `gap-x-4 ${tone} bg-${active ? "flex" : "grid"}`)}><span className="text-left" /></div>;',
  ].join('\n');
  const records = tailwindClassProperties(source, 3, 17);
  expect(records).toEqual(expect.arrayContaining([
    { property: 'display', className: 'flex', variants: [], origin: 'cva-base' },
    { property: 'minWidth', className: 'min-w-4', variants: [], origin: 'cva-variant' },
    { property: 'lineHeight', className: 'leading-tight', variants: [], origin: 'cva-variant' },
    { property: 'gridTemplateColumns', className: 'md:hover:grid-cols-3', variants: ['md', 'hover'], origin: 'expression' },
    { property: 'fontWeight', className: 'font-bold', variants: [], origin: 'expression' },
    { property: 'textDecorationLine', className: 'underline', variants: [], origin: 'conditional' },
    { property: 'overflow', className: 'overflow-hidden', variants: [], origin: 'conditional' },
    { property: 'columnGap', className: 'gap-x-4', variants: [], origin: 'expression' },
  ]));
  expect(records.filter(record => record.property === 'display')).toHaveLength(1);
  expect(records.some(record => record.property === 'textAlign')).toBe(false);
  expect(tailwindClassProperties('<div className="p-4 size-6" />', 1, 1)).toEqual(expect.arrayContaining([
    { property: 'paddingLeft', className: 'p-4', variants: [], origin: 'literal' },
    { property: 'height', className: 'size-6', variants: [], origin: 'literal' },
  ]));
  expect(tailwindClassProperties(source, 3, 16)).toEqual([]);
});

test.each(['.vue', '.svelte', '.astro', '.html'])('applies scoped Tailwind edits through the %s template writer', extension => {
  const element = '<div class="grid md:grid-rows-2 gap-x-2">Text</div>';
  const source = extension === '.vue' ? '<template>\n' + element + '\n</template>' : element;
  const output = transformTemplateBatch('Example' + extension, source, [{
    line: extension === '.vue' ? 2 : 1, column: 1,
    change: { type: 'class', property: 'gridTemplateRows', value: 'auto 1fr', breakpoint: 'md' },
  }], defaultTailwindTheme());
  expect(output.code).toBe(source.replace('md:grid-rows-2 gap-x-2', 'gap-x-2 md:grid-rows-[auto_1fr]'));
});

test.each(['.vue', '.svelte', '.astro', '.html'])('writes a quoted font family as a literal utility in %s', extension => {
  const element = '<div class="font-sans">Text</div>';
  const source = extension === '.vue' ? '<template>\n' + element + '\n</template>' : element;
  const output = transformTemplateBatch('Example' + extension, source, [{
    line: extension === '.vue' ? 2 : 1, column: 1,
    change: { type: 'class', property: 'fontFamily', value: '"Open Sans", sans-serif' },
  }], defaultTailwindTheme());
  expect(output.code).toBe(source.replace('font-sans', "font-[family-name:'Open_Sans',_sans-serif]"));
});
