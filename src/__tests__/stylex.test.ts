import { describe, expect, it } from 'vitest';
import { parse, print } from 'recast';
import { mutateStylex, stylexPropertyValues, stylexSources, updateStylexSource } from '../../packages/ast-writer/src/index.js';
import { tsxParser } from '../../packages/ast-writer/src/tsx-parser.js';

function sources(code: string) {
  const lines = code.split('\n');
  const line = lines.findIndex(line => line.includes('<div'));
  return stylexSources(code, line + 1, lines[line].indexOf('<div') + 1);
}

function fixture(declarations: string, args = 'styles.card') {
  return [
    "import stylex from '@stylexjs/stylex'",
    declarations,
    `const element = <div {...stylex.props(${args})} />`,
  ].join('\n');
}

describe('StyleX source edits', () => {
  it('resolves local props using the 1-based JSX and create call locations', () => {
    const code = fixture("const styles = stylex.create({ card: { color: 'red' } })");
    expect(sources(code)).toEqual([{
      variable: 'styles', key: 'card', createLine: 2, createColumn: 16, order: 0,
      conditional: false, editable: true, dedicated: true,
    }]);
    expect(stylexSources(code, 3, 1)).toEqual([]);
    expect(stylexPropertyValues(code, sources(code)[0])).toEqual([
      { property: 'color', value: 'red', conditions: {} },
    ]);
  });

  it('resolves renamed namespace, named imports and attrs while respecting lexical bindings', () => {
    const code = [
      "import * as sx from '@stylexjs/stylex'",
      "import { create as make, props, attrs as apply } from '@stylexjs/stylex'",
      'const a = sx.create({ card: { width: 10 } })',
      'const b = make({ card: { width: 20 } })',
      'const element = <div {...sx.props(a.card, b.card)} {...props(b.card)} {...apply(a.card)} {...sx.attrs(b.card)} />',
      'const shadowed = (sx: any) => <div {...sx.props(a.card)} />',
      'const shadowedStyles = (a: any) => <div {...props(a.card)} />',
    ].join('\n');
    expect(sources(code).map(({ variable, order, editable }) => [variable, order, editable])).toEqual([
      ['a', 0, true], ['b', 1, true], ['b', 2, true], ['a', 3, true], ['b', 4, true],
    ]);
    const lines = code.split('\n');
    expect(stylexSources(code, 6, lines[5].indexOf('<div') + 1)).toEqual([]);
    expect(stylexSources(code, 7, lines[6].indexOf('<div') + 1)[0]).toMatchObject({
      variable: 'a', key: 'card', editable: false, createLine: null,
    });
  });

  it('reports conditional branches, arrays, dynamic keys, function styles, and imported styles as read-only', () => {
    const code = fixture(
      "import other from './other'\nconst styles = stylex.create({ card: {}, alt: {}, dynamic: x => ({ width: x }) })",
      'on && styles.card, on ? styles.card : styles.alt, [styles.card], styles[key], styles.dynamic(10), other.card',
    );
    const refs = sources(code);
    expect(refs.map(({ key, conditional, order, editable }) => [key, conditional, order, editable])).toEqual([
      ['card', true, 0, false], ['card', true, 1, false], ['alt', true, 1, false],
      ['card', false, 2, false], ['', false, 3, false], ['dynamic', false, 4, false], ['card', false, 5, false],
    ]);
    refs.forEach(ref => expect(() => updateStylexSource(code, ref, { width: '12px' }))
      .toThrow(/^UNSUPPORTED_OPERATION: .+/));
  });

  it('preserves numeric authoring and writes new or existing string declarations as strings', () => {
    const code = fixture("const styles = stylex.create({ card: { width: 12, marginLeft: -2, height: '4px' } })");
    const ref = sources(code)[0];
    const output = updateStylexSource(code, ref, { width: '18px', marginLeft: '-3px', height: '6px', gap: '2px' });
    expect(stylexPropertyValues(output, ref)).toEqual([
      { property: 'width', value: 18, conditions: {} },
      { property: 'marginLeft', value: -3, conditions: {} },
      { property: 'height', value: '6px', conditions: {} },
      { property: 'gap', value: '2px', conditions: {} },
    ]);
    const ast = parse(code, { parser: tsxParser });
    mutateStylex(ast as any, ref, 'width', '50%');
    expect(stylexPropertyValues(print(ast).code, ref)[0].value).toBe('50%');
  });

  it('adds hover, media, and combined conditions and preserves the default', () => {
    const code = fixture("const styles = stylex.create({ card: { color: 'red' } })");
    const ref = sources(code)[0];
    const media = '@media (max-width: 600px)';
    const hover = updateStylexSource(code, ref, { color: 'blue' }, { pseudo: ':hover' });
    const responsive = updateStylexSource(hover, ref, { color: 'green', width: '100%' }, { media });
    const combined = updateStylexSource(responsive, ref, { color: 'yellow' }, { pseudo: ':hover', media });
    expect(stylexPropertyValues(combined, ref)).toEqual([
      { property: 'color', value: 'red', conditions: {
        default: 'red', ':hover': 'blue', [media]: 'green', [`${media} > :hover`]: 'yellow',
      } },
      { property: 'width', value: undefined, conditions: { [media]: '100%' } },
    ]);
    expect(combined).toMatch(/default: null/);
    expect(updateStylexSource(combined, ref, { color: null }, { pseudo: ':hover', media })).toBe(responsive);
  });

  it('removes conditions, collapses defaults and deletes whole declarations', () => {
    const code = fixture("const styles = stylex.create({ card: { color: { default: 'red', ':hover': 'blue' }, width: 10 } })");
    const ref = sources(code)[0];
    const plain = updateStylexSource(code, ref, { color: null }, { pseudo: ':hover' });
    expect(stylexPropertyValues(plain, ref)).toEqual([
      { property: 'color', value: 'red', conditions: {} },
      { property: 'width', value: 10, conditions: {} },
    ]);
    expect(updateStylexSource(plain, ref, { color: null, width: null }))
      .toBe(fixture('const styles = stylex.create({ card: {  } })'));
    const conditionalOnly = updateStylexSource(plain, ref, { height: '100%' }, { pseudo: 'hover' });
    expect(updateStylexSource(conditionalOnly, ref, { height: null }, { pseudo: 'hover' })).toBe(plain);
  });

  it('reports local and imported tokens without replacing them or locking unrelated properties', () => {
    const code = fixture([
      "import { palette } from './colors.stylex'",
      "const vars = stylex.defineVars({ foreground: 'red' })",
      'const styles = stylex.create({ card: { color: vars.foreground, backgroundColor: palette.background, width: 10 } })',
    ].join('\n'));
    const ref = sources(code)[0];
    expect(stylexPropertyValues(code, ref).slice(0, 2)).toEqual([
      { property: 'color', value: { token: 'vars.foreground' }, conditions: {} },
      { property: 'backgroundColor', value: { token: 'palette.background' }, conditions: {} },
    ]);
    expect(() => updateStylexSource(code, ref, { color: 'blue' })).toThrow('UNSUPPORTED_OPERATION: StyleX token references');
    expect(() => updateStylexSource(code, ref, { backgroundColor: null })).toThrow('UNSUPPORTED_OPERATION: StyleX token references');
    expect(updateStylexSource(code, ref, { width: '14px' })).toBe(code.replace('width: 10', 'width: 14'));
  });

  it.each(['...other, color: "red"', '[key]: "red"', 'color: getColor()', 'color: { default: "red", ...other }'])(
    'refuses unsafe object edits for %s',
    properties => {
      const code = fixture(`const styles = stylex.create({ card: { ${properties} } })`);
      expect(() => updateStylexSource(code, sources(code)[0], { color: 'blue' })).toThrow(/^UNSUPPORTED_OPERATION:/);
    },
  );

  it('preserves untouched bytes including CRLF, leading tabs, comments, and JSX indentation', () => {
    const code = [
      "import * as sx from '@stylexjs/stylex'  ",
      'function Example() {',
      "\tconst styles = sx.create({ card: { color: 'red',    width : 4 }, other: {} }) // keep",
      '\treturn  <div {...sx.props(styles.card)}>  hi  </div>',
      '}  ',
      '',
    ].join('\r\n');
    const ref = sources(code)[0];
    expect(ref.createColumn).toBe(code.split('\r\n')[2].indexOf('sx.create') + 1);
    expect(updateStylexSource(code, ref, { color: 'blue' })).toBe(code.replace("'red'", "'blue'"));
    const conditional = updateStylexSource(code, ref, { color: 'blue' }, { pseudo: 'hover' });
    expect(conditional).toBe(code.replace("color: 'red'", "color: { default: 'red', ':hover': 'blue' }"));
    expect(updateStylexSource(conditional, ref, { color: null }, { pseudo: 'hover' })).toBe(code);
  });
});
