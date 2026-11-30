import { parse as babelParse } from '@babel/parser';
import traverseModule, { type NodePath } from '@babel/traverse';
import _generate from '@babel/generator';
import * as t from '@babel/types';
import { parse as recastParse, print as recastPrint } from 'recast';
import { tsxParser } from './tsx-parser.js';
import { mutateStructure, structuralKinds, type StructuralChange } from './structure.js';
import { mutateProp } from './props.js';
import { layoutStyles } from './layout.js';
import { CLASS_HELPERS, readClassExpression, type BindingScope, type ClassPiece, type VariantOption } from './class-expression.js';
import { spliceChanges } from './splice.js';
import { mutateStylex, printStylexEdits, stylexSources } from './stylex.js';
import { mutationVariants, splitClassVariants, defaultTailwindTheme, isColorValue, isFontSizeValue, colorToken,
  spacingToken, spacingTokenPx, fontSizeToken, lengthToPx, kebabToCamel, formattingWhitespace, computeNodeHash, type MutationScope, type StylexChange, type TailwindTheme as CoreTailwindTheme } from '@srivarsank/core';

const traverse = (traverseModule as any).default || traverseModule;
const generate = (_generate as any).default || _generate;

/** Print an edited file. Edits are spliced into the source where possible, so nothing else changes. */
export function printEdited(source: string, ast: any): string {
  const spliced = spliceChanges(source, ast, code => tsxParser.parse(code));
  if (spliced !== null) return spliced;
  // Recast prints every changed string with one quote style. Keep single quotes when every changed string had them.
  const quotes = new Set<string>();
  traverse(ast, { StringLiteral(p: { node: t.StringLiteral }) {
    const raw = p.node.extra?.raw;
    if (typeof raw === 'string' && p.node.extra?.rawValue !== p.node.value) quotes.add(raw[0]);
  } });
  return recastPrint(ast, { lineTerminator: source.includes('\r\n') ? '\r\n' : '\n',
    ...(quotes.size === 1 && quotes.has("'") ? { quote: 'single' as const } : {}) }).code;
}

/** Same hash as the one core stamps into data-gl-source, so a stale node is detected. */
export { computeNodeHash };

/** The edited file must still parse. Babel does this check, so the TypeScript compiler is not bundled into dist. */
function validateTypeScript(code: string) {
  try {
    babelParse(code, { sourceType: 'module', plugins: ['jsx', 'typescript'] });
  } catch (error) {
    throw new Error(`TypeScript syntax validation failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function findJSXElementAt(
  sourceCode: string,
  line: number,
  column: number
): any {
  const ast = babelParse(sourceCode, {
    sourceType: 'module',
    plugins: ['jsx', 'typescript'],
  });

  let targetNode: any = null;

  traverse(ast, {
    JSXOpeningElement(path: any) {
      const loc = path.node.loc;
      if (loc && loc.start.line === line && loc.start.column === column - 1) {
        targetNode = path.node;
        path.stop();
      }
    },
  });

  return targetNode;
}

interface TailwindTheme extends CoreTailwindTheme {
  utilities?: Map<string, Map<string, string>>;
}

const DEFAULT_THEME = defaultTailwindTheme();
const SPACING_PREFIXES: Record<string, string> = {
  marginLeft: 'ml-', marginRight: 'mr-', marginTop: 'mt-', marginBottom: 'mb-', margin: 'm-',
  paddingLeft: 'pl-', paddingRight: 'pr-', paddingTop: 'pt-', paddingBottom: 'pb-', padding: 'p-',
  paddingInline: 'px-', paddingBlock: 'py-', width: 'w-', height: 'h-', gap: 'gap-', rowGap: 'gap-y-',
  columnGap: 'gap-x-', minWidth: 'min-w-', maxWidth: 'max-w-', minHeight: 'min-h-', maxHeight: 'max-h-',
  flexBasis: 'basis-', top: 'top-', right: 'right-', bottom: 'bottom-', left: 'left-',
};
const COLOR_PREFIXES: Record<string, string> = { color: 'text-', backgroundColor: 'bg-', borderColor: 'border-' };
const OTHER_PREFIXES: Record<string, string> = {
  opacity: 'opacity-', borderRadius: 'rounded-', borderTopLeftRadius: 'rounded-tl-', borderTopRightRadius: 'rounded-tr-',
  borderBottomRightRadius: 'rounded-br-', borderBottomLeftRadius: 'rounded-bl-', borderWidth: 'border-',
  fontFamily: 'font-', fontWeight: 'font-', lineHeight: 'leading-', letterSpacing: 'tracking-',
  boxShadow: 'shadow-', backgroundImage: 'bg-', flexGrow: 'grow-', flexShrink: 'shrink-',
  gridTemplateColumns: 'grid-cols-', gridTemplateRows: 'grid-rows-', translate: 'translate-',
};

function keywords(prefix: string, words: string): Record<string, string> {
  return Object.fromEntries(words.split(' ').map(word => [word, prefix + word]));
}

// start/end differ from flex-start/flex-end in a reversed flex container.
const flexAlignment = (prefix: string) => ({
  ...keywords(prefix, 'center stretch'), 'flex-start': prefix + 'start', 'flex-end': prefix + 'end',
});
const KEYWORDS: Record<string, Record<string, string>> = {
  display: { ...keywords('', 'block inline-block inline flex inline-flex grid inline-grid contents flow-root list-item table inline-table table-caption table-cell table-column table-column-group table-footer-group table-header-group table-row-group table-row'), none: 'hidden' },
  position: keywords('', 'static relative absolute fixed sticky'),
  flexDirection: { row: 'flex-row', 'row-reverse': 'flex-row-reverse', column: 'flex-col', 'column-reverse': 'flex-col-reverse' },
  flexWrap: { wrap: 'flex-wrap', 'wrap-reverse': 'flex-wrap-reverse', nowrap: 'flex-nowrap' },
  justifyContent: { ...flexAlignment('justify-'), normal: 'justify-normal', 'space-between': 'justify-between',
    'space-around': 'justify-around', 'space-evenly': 'justify-evenly' },
  alignItems: { ...flexAlignment('items-'), baseline: 'items-baseline' },
  alignSelf: { ...flexAlignment('self-'), baseline: 'self-baseline', auto: 'self-auto' },
  gridAutoFlow: { row: 'grid-flow-row', column: 'grid-flow-col', dense: 'grid-flow-dense',
    'row dense': 'grid-flow-row-dense', 'dense row': 'grid-flow-row-dense',
    'column dense': 'grid-flow-col-dense', 'dense column': 'grid-flow-col-dense' },
  overflow: keywords('overflow-', 'visible hidden clip scroll auto'),
  textAlign: keywords('text-', 'left center right justify start end'),
  borderStyle: keywords('border-', 'solid dashed dotted double hidden none'),
  fontStyle: { italic: 'italic', normal: 'not-italic' },
  textDecorationLine: { none: 'no-underline', underline: 'underline', overline: 'overline', 'line-through': 'line-through' },
};

const DEFAULT_LEADING = new Map([['none', '1'], ['tight', '1.25'], ['snug', '1.375'],
  ['normal', '1.5'], ['relaxed', '1.625'], ['loose', '2']]);
const DEFAULT_TRACKING = new Map([['tighter', '-0.05em'], ['tight', '-0.025em'], ['normal', '0em'],
  ['wide', '0.025em'], ['wider', '0.05em'], ['widest', '0.1em']]);
const WEIGHTS = new Map(['thin', 'extralight', 'light', 'normal', 'medium', 'semibold', 'bold', 'extrabold', 'black']
  .map((name, index) => [name, String((index + 1) * 100)]));
const SIZE_SUFFIXES = /^(auto|full|min|max|fit|screen|sv[wh]|lv[wh]|dv[wh]|none|prose|screen-(sm|md|lg|xl|2xl)|[1-9]\d*\/[1-9]\d*)$/;
const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)$/;
const LENGTH = /^(?:-?(?:\d+\.?\d*|\.\d+)(?:%|px|r?em|r?ex|r?ch|r?cap|r?ic|r?lh|[sld]?v(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max)|cm|mm|in|pt|pc|q)|0)$/i;
const CSS_WIDE = /^(inherit|initial|unset|revert|revert-layer)$/;
const FUNCTION = /^(var|env|calc|min|max|clamp|anchor|anchor-size)\(/;
const IMAGE = /^(?:url|(?:repeating-)?(?:linear|radial|conic)-gradient|image|image-set|cross-fade|element)\(/i;
const LINE_HEIGHT_MODIFIER = /\/(?:[\w.-]+|\[.+\])$/;
const FLEX_SHORTHAND = /^flex-(?:auto|initial|none|\d+(?:\/\d+)?|\[.+\]|\(.+\))$/;

function cssProperty(property: string): string {
  return property.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
}

function utilityName(c: string): string {
  return splitClassVariants(c).at(-1)!.replace(/^!|!$/g, '');
}

function arbitraryPart(suffix: string): string | undefined {
  return suffix.match(/^\[(.+)\](?:\/.+)?$/)?.[1] ?? suffix.match(/^\((.+)\)(?:\/.+)?$/)?.[1];
}

function utilityScale(property: string, prefix: string, theme: TailwindTheme): Map<string, string> | undefined {
  return theme.utilities?.get(property === 'fontWeight' ? 'font-weight-' : prefix)
    ?? (property === 'lineHeight' ? DEFAULT_LEADING : property === 'letterSpacing' ? DEFAULT_TRACKING : undefined);
}

function hasScaleToken(property: string, prefix: string, suffix: string, theme: TailwindTheme): boolean {
  return !!utilityScale(property, prefix, theme)?.has(suffix);
}

/** Only positively identified utilities match, so unrelated classes survive an edit. */
function matchesProperty(c: string, property: string, theme: TailwindTheme = DEFAULT_THEME): boolean {
  const name = utilityName(c);
  if (name.startsWith('[' + cssProperty(property) + ':') && name.endsWith(']')) return true;
  if (Object.values(KEYWORDS[property] ?? {}).includes(name)) return true;
  if (property === 'justifyContent') return /^justify-(?:baseline|(?:start|end|center|between|around|evenly|stretch)-safe)$/.test(name);
  if (property === 'alignItems' || property === 'alignSelf') {
    return new RegExp('^' + (property === 'alignItems' ? 'items' : 'self') + '-(?:baseline-last|(?:end|center)-safe)$').test(name);
  }
  const spacing = SPACING_PREFIXES[property];
  const color = COLOR_PREFIXES[property];
  const prefix = spacing ?? color ?? OTHER_PREFIXES[property] ?? (property === 'fontSize' ? 'text-' : undefined);
  if (!prefix) return false;
  if (!name.startsWith(prefix) && name === prefix.slice(0, -1)) {
    return ['borderWidth', 'borderRadius', 'borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomLeftRadius',
      'borderBottomRightRadius', 'boxShadow', 'flexGrow', 'flexShrink'].includes(property);
  }
  const unsigned = name.replace(/^-/, '');
  if (!unsigned.startsWith(prefix)) return false;
  const suffix = unsigned.slice(prefix.length);
  const arbitrary = arbitraryPart(suffix);
  if (spacing) {
    return arbitrary !== undefined || hasScaleToken(property, prefix, suffix, theme)
      || theme.spacing.has(suffix) || (theme.spacingStep !== undefined && /^\d+(?:\.\d+)?$/.test(suffix))
      || (/^(?:w-|h-|m[trbl]?-|min-[wh]-|max-[wh]-|basis-|top-|right-|bottom-|left-)$/.test(prefix) && SIZE_SUFFIXES.test(suffix));
  }
  const isColor = isColorValue(suffix, theme);
  const isSize = property === 'color' || property === 'fontSize';
  if (color) {
    return isColor && (!isSize || (!isFontSizeValue(suffix, theme) && !Object.values(KEYWORDS.textAlign).includes(name)))
      && (property !== 'borderColor' || !matchesProperty(c, 'borderWidth', theme) && !matchesProperty(c, 'borderStyle', theme))
      && (property !== 'backgroundColor' || !matchesProperty(c, 'backgroundImage', theme));
  }
  if (property === 'fontSize') return !isColor && isFontSizeValue(suffix, theme) && !Object.values(KEYWORDS.textAlign).includes(name);
  if (property === 'backgroundImage') {
    return hasScaleToken(property, prefix, suffix, theme) || /^(none|gradient-to-(?:t|tr|r|br|b|bl|l|tl)|(?:linear|radial|conic)(?:-to-(?:t|tr|r|br|b|bl|l|tl)|-\d+|-\[.+\]|-\(.+\))?(?:\/[\w-]+)?)$/.test(suffix)
      || !!arbitrary && (/^(image|url):/.test(arbitrary) || IMAGE.test(arbitrary));
  }
  if (property === 'borderWidth') {
    return /^\d+(?:\.\d+)?$/.test(suffix) || hasScaleToken(property, prefix, suffix, theme)
      || !!arbitrary && (/^(length|line-width):/.test(arbitrary) || /^(calc|min|max|clamp)\(/.test(arbitrary) || LENGTH.test(arbitrary) || /^(thin|medium|thick)$/.test(arbitrary));
  }
  if (property === 'fontWeight' || property === 'fontFamily') {
    const weight = WEIGHTS.has(suffix) || hasScaleToken('fontWeight', prefix, suffix, theme)
      || !!arbitrary && (/^(number|integer):/.test(arbitrary) || NUMBER.test(arbitrary));
    const family = /^(sans|serif|mono)$/.test(suffix) || hasScaleToken('fontFamily', prefix, suffix, theme)
      || !!arbitrary && (/^(family-name|generic-name):/.test(arbitrary) || /^[\w"'][^:]*,[^:]*$/.test(arbitrary) || /^['"]/.test(arbitrary) || /^[a-zA-Z][\w-]*$/.test(arbitrary));
    return property === 'fontWeight' ? weight && !family : family && !weight;
  }
  if (property === 'boxShadow') {
    return !isColor && (/^(2xs|xs|sm|md|lg|xl|2xl|inner|none)$/.test(suffix) || hasScaleToken(property, prefix, suffix, theme)
      || !!arbitrary && /^(?:(?:inset_)?-?(?:\d|\.)|var\(|--)/.test(arbitrary));
  }
  if (hasScaleToken(property, prefix, suffix, theme) || arbitrary !== undefined) return true;
  switch (property) {
    case 'lineHeight': return /^(none|tight|snug|normal|relaxed|loose|[3-9]|10)$/.test(suffix) || !!theme.spacingStep && /^\d+(?:\.\d+)?$/.test(suffix);
    case 'letterSpacing': return /^(tighter|tight|normal|wide|wider|widest)$/.test(suffix);
    case 'opacity': case 'flexGrow': case 'flexShrink': return /^\d+(?:\.\d+)?$/.test(suffix);
    case 'gridTemplateColumns': case 'gridTemplateRows': return /^(none|subgrid|[1-9]\d*)$/.test(suffix);
    case 'translate': return /^(none|full|px|\d+(?:\.\d+)?|\d+\/\d+)$/.test(suffix);
    default: return property.startsWith('border') && /^(none|2xs|xs|sm|md|lg|xl|2xl|3xl|4xl|full)$/.test(suffix);
  }
}

/** The token part of a matching class (`bg-primary/50` → `primary`). */
function classToken(c: string, prefix: string): string | null {
  const name = utilityName(c).replace(/^-/, '');
  if (!name.startsWith(prefix)) return null;
  const token = name.slice(prefix.length);
  return arbitraryPart(token) === undefined ? token.split('/')[0] : null;
}

function unsupportedValue(property: string, value: string): never {
  throw new Error('UNSUPPORTED_OPERATION: No exact Tailwind value for ' + property + ': ' + JSON.stringify(value) + '.');
}

/** Encode a single balanced CSS value as a Tailwind arbitrary value. */
function encodeValue(property: string, value: string): string {
  const stack: string[] = [];
  let encoded = '', quote = '';
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '\\' || /[\x00-\x1f\x7f{}]/.test(char)) unsupportedValue(property, value);
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '(' || char === '[') {
      stack.push(char === '[' ? ']' : /url$/i.test(value.slice(0, i)) ? 'url' : ')');
    } else if (char === ')' || char === ']') {
      const open = stack.pop();
      if (open !== char && !(open === 'url' && char === ')')) unsupportedValue(property, value);
    } else if (char === ';' || char === '!' || char === '<' || char === '>') {
      unsupportedValue(property, value);
    }
    if (/\s/.test(char)) {
      if (stack.includes('url')) unsupportedValue(property, value);
      encoded += '_';
    } else if (char === '_' && !stack.includes('url') && !/var\(\s*--[^\s,()]*$/.test(value.slice(0, i))) {
      encoded += '\\_';
    } else {
      encoded += char;
    }
  }
  if (!encoded || quote || stack.length) unsupportedValue(property, value);
  return encoded;
}

function matchingScaleValue(scale: Map<string, string> | undefined, value: string): string | undefined {
  const normalize = (raw: string) => raw.trim().replace(/"[^"]*"|'[^']*'|\s*,\s*|\s+/g, part =>
    part.startsWith('"') || part.startsWith("'") ? part : part.includes(',') ? ',' : ' ');
  for (const [name, css] of scale ?? []) if (normalize(css) === normalize(value)) return name;
  return undefined;
}

function namedUtility(prefix: string, token: string): string {
  return token ? prefix + token : prefix.slice(0, -1);
}

/** The class for the exact edited value, using known theme tokens where possible. */
function getNewClass(property: string, value: unknown, theme: TailwindTheme, existing: string[] = []): string {
  const clean = String(value ?? '').trim();
  const spacing = SPACING_PREFIXES[property];
  const color = COLOR_PREFIXES[property];
  const keywords = KEYWORDS[property];
  const prefix = spacing ?? color ?? OTHER_PREFIXES[property] ?? (property === 'fontSize' ? 'text-' : '');
  if (!prefix && !keywords) throw new Error('UNSUPPORTED_OPERATION: No Tailwind authoring rule for ' + property + '.');
  const arbitrary = () => encodeValue(property, clean.replace(/"[^"]*"|'[^']*'/g, quoted =>
    quoted.startsWith('"') && !quoted.includes("'") ? "'" + quoted.slice(1, -1) + "'" : quoted));
  const declaration = () => '[' + cssProperty(property) + ':' + arbitrary() + ']';

  if (CSS_WIDE.test(clean)) return declaration();
  if (keywords) {
    if (Object.hasOwn(keywords, clean)) return keywords[clean];
    const extra = property === 'justifyContent' || property === 'alignItems' || property === 'alignSelf'
      ? /^(?:(?:safe|unsafe) )?(?:start|end|center|flex-start|flex-end|self-start|self-end|left|right)$|^(?:normal|baseline|first baseline|last baseline|auto|stretch)$/
      : property === 'borderStyle' ? /^(groove|ridge|inset|outset)$/
      : property === 'fontStyle' ? /^oblique(?: -?\d+(?:\.\d+)?deg)?$/
      : property === 'textDecorationLine' ? /^(?:underline|overline|line-through)(?: (?:underline|overline|line-through))+$/
      : property === 'overflow' ? /^(?:auto|visible|hidden|clip|scroll) (?:auto|visible|hidden|clip|scroll)$/
      : property === 'display' ? /^(?:block|inline) (?:flow|flow-root|flex|grid|table)$/
      : /^(?!)$/;
    if (extra.test(clean) || /^var\(/.test(clean)) return declaration();
    unsupportedValue(property, clean);
  }
  const scale = utilityScale(property, prefix, theme);
  const unitlessLength = !!spacing || property === 'fontSize' || property === 'borderWidth'
    || property.startsWith('border') && property.endsWith('Radius') || property === 'letterSpacing';
  const length = unitlessLength && NUMBER.test(clean) ? clean + 'px' : clean;
  const token = matchingScaleValue(scale, length);
  if (token !== undefined) {
    const utility = namedUtility(prefix, token);
    if (matchesProperty(utility, property, theme)) return utility;
  }
  if (color) {
    const token = colorToken(clean, theme, existing);
    if (token && matchesProperty(prefix + token, property, theme)) return prefix + token;
    if (!/^(?:#[\da-f]{3,8}|[a-z-]+|(?:var|env|rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark|device-cmyk)\(.*\))$/i.test(clean)) {
      unsupportedValue(property, clean);
    }
    const suffix = '[' + arbitrary() + ']';
    return prefix + (isColorValue(suffix, theme) ? suffix : '[color:' + arbitrary() + ']');
  }
  if (spacing) {
    const flags: Record<string, string> = { '100%': 'full', 'min-content': 'min', 'max-content': 'max', 'fit-content': 'fit', auto: 'auto', none: 'none' };
    const flag = flags[clean];
    const usesSizeKeywords = /^(?:[wh]|m(?:in|ax)-[wh])-$/.test(prefix);
    if (flag && !(theme.version === 3 && scale) && (flag === 'none' ? /^max-[wh]-$/.test(prefix) : usesSizeKeywords && flag !== 'auto'
      || flag === 'auto' && /^(?:[wh]|m[trbl]?|basis|top|right|bottom|left)-$/.test(prefix)
      || flag === 'full' && prefix === 'basis-')) return prefix + flag;
    const negative = /^m[trbl]?-|^(top|right|bottom|left)-$/.test(prefix);
    const validKeyword = /^(?:w-|h-|m(?:in|ax)-[wh]-|basis-)$/.test(prefix)
      && /^(?:min-content|max-content|fit-content(?:\(.*\))?|stretch|content)$/.test(length)
      || (negative || /^(?:[wh]-|min-[wh]-|basis-)$/.test(prefix)) && length === 'auto'
      || /^gap-/.test(prefix) && length === 'normal'
      || /^max-[wh]-$/.test(prefix) && length === 'none';
    if (!LENGTH.test(length) && !FUNCTION.test(length) && !validKeyword
      || !negative && /^-/.test(length)) unsupportedValue(property, clean);
    const px = lengthToPx(length);
    const customSpacing = theme.version === 4 && matchingScaleValue(theme.spacing, length);
    if (customSpacing) return prefix + customSpacing;
    const themeToken = scale === undefined && px !== null ? spacingToken(Math.abs(px), theme) : null;
    if (themeToken && px !== null && (px >= 0 || negative)) return (px < 0 ? '-' : '') + prefix + themeToken;
    return prefix + '[' + encodeValue(property, length) + ']';
  }
  if (property === 'fontSize') {
    const px = lengthToPx(length);
    // A font-size token sets line-height as well. Preserve token authoring where already used.
    const token = existing.some(name => theme.fontSizes.has(name)) && px !== null ? fontSizeToken(px, theme) : null;
    if (token && matchesProperty(prefix + token, property, theme)) return prefix + token;
    if (LENGTH.test(length) || FUNCTION.test(length)) {
      return prefix + '[' + (FUNCTION.test(length) ? 'length:' : '') + encodeValue(property, length) + ']';
    }
    if (/^(xx-small|x-small|small|medium|large|x-large|xx-large|xxx-large|smaller|larger|math)$/.test(clean)) return declaration();
    unsupportedValue(property, clean);
  }
  if (property === 'fontFamily') {
    if (/^var\(/.test(clean)) return declaration();
    if (!/^(?:[a-z_-]|['"])/i.test(clean)) unsupportedValue(property, clean);
    return prefix + '[family-name:' + arbitrary() + ']';
  }
  if (property === 'fontWeight') {
    const numeric = clean === 'normal' ? '400' : clean === 'bold' ? '700' : clean;
    const weights = scale ?? WEIGHTS;
    if (weights.has(clean) && !/^(normal|bold|bolder|lighter)$/.test(clean) && !NUMBER.test(clean)) {
      const utility = prefix + clean;
      if (matchesProperty(utility, property, theme)) return utility;
    }
    const weight = matchingScaleValue(weights, numeric);
    if (weight && matchesProperty(prefix + weight, property, theme)) return prefix + weight;
    if (NUMBER.test(numeric) && +numeric >= 1 && +numeric <= 1000) return prefix + '[' + numeric + ']';
    if (/^(bolder|lighter|var\(.+\))$/.test(clean)) return declaration();
    unsupportedValue(property, clean);
  }
  if (property === 'backgroundImage') {
    if (clean === 'none') return 'bg-none';
    if (IMAGE.test(clean)) return prefix + '[' + arbitrary() + ']';
    if (/^var\(/.test(clean)) return declaration();
    unsupportedValue(property, clean);
  }
  if (property === 'boxShadow') {
    if (clean === 'none') return 'shadow-none';
    if (/^(inset\s+)?-?(?:\d|\.)/.test(clean)) return prefix + '[' + arbitrary() + ']';
    if (/^(?:var\(|inset\s|[\w-]+\(|#[\da-f]+\s|[a-z]+\s)/i.test(clean)) return declaration();
    unsupportedValue(property, clean);
  }
  if (property === 'gridTemplateColumns' || property === 'gridTemplateRows') {
    const count = NUMBER.test(clean) ? Number(clean) : Number(clean.match(/^repeat\(\s*(\d+)\s*,\s*minmax\(\s*0\s*,\s*1fr\s*\)\s*\)$/)?.[1]);
    if (Number.isSafeInteger(count) && count > 0) {
      const configured = scale?.get(String(count));
      if (configured && /^repeat\(\s*\d+\s*,\s*minmax\(\s*0\s*,\s*1fr\s*\)\s*\)$/.test(configured)
        && Number(configured.match(/\d+/)?.[0]) === count || scale === undefined && (count <= 12 || theme.version === 4)) return prefix + count;
      return prefix + '[repeat(' + count + ',minmax(0,1fr))]';
    }
    if (NUMBER.test(clean)) unsupportedValue(property, clean);
    if (clean === 'none') return theme.version === 3 && scale ? prefix + '[none]' : prefix + clean;
    if (/^(?:subgrid|masonry)$/.test(clean)) return declaration();
    if (/^(?:\[|(?:repeat|minmax|fit-content|var|calc|min|max|clamp)\(|(?:auto|min-content|max-content)(?:\s|$)|(?:\d|\.))/.test(clean)) return prefix + '[' + arbitrary() + ']';
    unsupportedValue(property, clean);
  }
  if (property === 'translate') {
    // v3 axis utilities write transform, which would compose with the individual translate property.
    if (clean === 'none' || FUNCTION.test(clean) || clean.split(/\s+/).length <= 3 && clean.split(/\s+/).every(part => LENGTH.test(part))) return declaration();
    unsupportedValue(property, clean);
  }
  if (property === 'flexGrow' || property === 'flexShrink') {
    if (NUMBER.test(clean) && +clean >= 0) {
      if (scale === undefined && +clean <= 1 && Number.isInteger(+clean)) return +clean ? prefix.slice(0, -1) : prefix + '0';
      return prefix + '[' + clean + ']';
    }
    if (FUNCTION.test(clean)) return declaration();
    unsupportedValue(property, clean);
  }
  if (property === 'opacity' || property === 'lineHeight') {
    if (property === 'lineHeight' && clean === 'normal') return 'leading-[normal]';
    const valid = property === 'lineHeight' ? (NUMBER.test(clean) || LENGTH.test(clean)) && !clean.startsWith('-')
      : NUMBER.test(clean) || /^-?(?:\d+\.?\d*|\.\d+)%$/.test(clean);
    if (valid || FUNCTION.test(clean)) return prefix + '[' + arbitrary() + ']';
    unsupportedValue(property, clean);
  }
  if (property === 'letterSpacing' && clean === 'normal') return declaration();
  if (property === 'borderWidth') {
    const widths = clean.split(/\s+/);
    const width = (part: string) => /^(thin|medium|thick)$/.test(part)
      || LENGTH.test(part) && !part.startsWith('-') && !part.endsWith('%');
    if (/^(thin|medium|thick)$/.test(clean) || FUNCTION.test(clean)
      || widths.length > 1 && widths.length <= 4 && widths.every(width)) return declaration();
    if (LENGTH.test(length) && !length.startsWith('-') && !length.endsWith('%')) {
      if (scale === undefined && /^(?:0|1|2|4|8)px$/.test(length)) return namedUtility(prefix, length === '1px' ? '' : length.slice(0, -2));
      return prefix + '[' + length + ']';
    }
    unsupportedValue(property, clean);
  }
  if (property.startsWith('border') && property.endsWith('Radius')) {
    if (length.split(/[\s/]+/).every(part => LENGTH.test(part) && !part.startsWith('-')) || FUNCTION.test(length)) {
      return prefix + '[' + encodeValue(property, length) + ']';
    }
    unsupportedValue(property, clean);
  }
  if (LENGTH.test(length) && !length.endsWith('%') || FUNCTION.test(length)) return prefix + '[' + encodeValue(property, length) + ']';
  unsupportedValue(property, clean);
}

function getExistingValue(classes: string[], property: string, theme: TailwindTheme): number | null {
  const current = classes.find(name => matchesProperty(name, property, theme));
  if (!current) return 0;
  const name = utilityName(current);
  const arbitrary = name.match(/-\[(-?(?:\d+\.?\d*|\.\d+)(?:px)?)\]$/)?.[1];
  if (arbitrary !== undefined) return lengthToPx(arbitrary);
  const prefix = SPACING_PREFIXES[property];
  const token = prefix && classToken(current, prefix);
  if (!prefix || !token) return null;
  const configured = utilityScale(property, prefix, theme)?.get(token);
  const px = configured === undefined ? spacingTokenPx(token, theme) : lengthToPx(configured);
  return px === null ? null : name.startsWith('-') ? -px : px;
}

/** Base utilities emitted by the style writer, for source-only workspace previews. */
export function workspaceUtilityStyles(classes: string[], theme: TailwindTheme = DEFAULT_THEME) {
  const styles: Record<string, string> = {};
  const prefixes = { ...SPACING_PREFIXES, ...COLOR_PREFIXES, ...OTHER_PREFIXES, fontSize: 'text-' };
  for (const name of classes) {
    if (splitClassVariants(name).length !== 1) continue;
    const declaration = /^\[([a-z][\w-]*):(.+)\]$/.exec(name);
    if (declaration) {
      styles[kebabToCamel(declaration[1])] = declaration[2].replace(/\\_|_/g, match => match === '_' ? ' ' : '_');
      continue;
    }
    for (const [property, values] of Object.entries(KEYWORDS)) {
      const keyword = Object.entries(values).find(([, utility]) => utility === name)?.[0];
      if (keyword) styles[property] = keyword;
    }
    for (const [property, prefix] of Object.entries(prefixes)) {
      if (!matchesProperty(name, property, theme)) continue;
      const token = utilityName(name).replace(/^-/, '').slice(prefix.length);
      const arbitrary = /^\[(.+)\]$/.exec(token)?.[1];
      const px = SPACING_PREFIXES[property] && getExistingValue([name], property, theme);
      const value = arbitrary?.replace(/^(?:color|family-name|image|url|length|size):/, '')
        .replace(/\\_|_/g, match => match === '_' ? ' ' : '_')
        ?? (typeof px === 'number' ? px + 'px' : undefined)
        ?? utilityScale(property, prefix, theme)?.get(token)
        ?? (COLOR_PREFIXES[property] ? theme.colors.get(token) : undefined)
        ?? (property === 'fontSize' ? theme.fontSizes.get(token) : undefined)
        ?? (property === 'borderRadius' && token === 'full' ? '9999px' : undefined);
      if (value) styles[property] = value;
    }
  }
  return styles;
}

export function updateClassString(
  existingClasses: string,
  property: string,
  value: any,
  breakpoint?: string,
  pseudoState?: string,
  theme: TailwindTheme = DEFAULT_THEME
): string {
  const variants = mutationVariants({ breakpoint, pseudoState }, [...theme.breakpoints.keys()]);
  if (property === 'className') {
    if (variants.length) throw new Error('UNSUPPORTED_SCOPE: Replace individual properties in a scoped edit.');
    return value;
  }

  const classes = existingClasses.split(/\s+/).filter(Boolean);
  const plan = planClassEdit(classes, property, value, breakpoint, pseudoState, theme);
  return [...classes.filter(c => !plan.replaces(c)), plan.added].join(' ');
}

const SIDES: Record<string, string> = {
  padding: 'trbl', paddingInline: 'rl', paddingBlock: 'tb',
  paddingTop: 't', paddingRight: 'r', paddingBottom: 'b', paddingLeft: 'l',
  margin: 'trbl', marginTop: 't', marginRight: 'r', marginBottom: 'b', marginLeft: 'l',
};

/** Properties whose classes set part of `property`, such as `px-4` for padding. */
function overlappingProperties(property: string): string[] {
  const sides = SIDES[property];
  if (!sides) return [property];
  const family = property.startsWith('padding') ? 'padding' : 'margin';
  return Object.keys(SIDES).filter(other => other.startsWith(family) && [...SIDES[other]].some(side => sides.includes(side)));
}

/** Classes that set part of a property without being one of its own, such as `size-9` for width. */
const ALSO_SETS: Record<string, RegExp> = {
  width: /^size-/, height: /^size-/,
  gap: /^gap-[xy]-/, rowGap: /^gap-(?![xy]-)/, columnGap: /^gap-(?![xy]-)/,
  flexGrow: FLEX_SHORTHAND, flexShrink: FLEX_SHORTHAND, flexBasis: FLEX_SHORTHAND,
  overflow: /^overflow-[xy]-(?:auto|visible|hidden|clip|scroll|\[.+\])$/,
  translate: /^-?translate-[xyz]-(?:full|px|\d+(?:\.\d+)?|\d+\/\d+|\[.+\])$/,
  borderRadius: /^rounded-(?:[trblse]|tl|tr|br|bl|ss|se|es|ee)(?:-|$)/,
  borderTopLeftRadius: /^rounded(?:-|$)(?![trblse](?:-|$)|[tb][lr](?:-|$))/,
  borderTopRightRadius: /^rounded(?:-|$)(?![trblse](?:-|$)|[tb][lr](?:-|$))/,
  borderBottomLeftRadius: /^rounded(?:-|$)(?![trblse](?:-|$)|[tb][lr](?:-|$))/,
  borderBottomRightRadius: /^rounded(?:-|$)(?![trblse](?:-|$)|[tb][lr](?:-|$))/,
  margin: /^m[xy]-/, marginTop: /^my-/, marginBottom: /^my-/, marginLeft: /^mx-/, marginRight: /^mx-/,
};

const NOT_COLOR: Record<string, RegExp> = {
  backgroundColor: /^bg-(\[(url|image|length|size|position)|(no-)?repeat|cover|contain|auto|fixed|local|scroll|center|top|bottom|left|right|clip-|origin-|blend-|gradient-|linear-|radial-|conic-|none$)/,
  color: /^text-(left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|shadow)/,
  borderColor: /^border(-[xytrblse])?(-\d+|-\[\d+px\])?$|^border-(solid|dashed|dotted|double|hidden|none|collapse|separate|spacing)/,
};

/**
 * A color class the theme does not name, such as `bg-primary` without the
 * project theme. Edits are refused rather than risk an override.
 */
function mayBeColor(c: string, property: string, theme: TailwindTheme): boolean {
  const prefix = COLOR_PREFIXES[property];
  const name = utilityName(c);
  if (!prefix || !name.startsWith(prefix) || NOT_COLOR[property].test(name)) return false;
  return !(property === 'color' && isFontSizeValue(name.slice(prefix.length), theme))
    && !(property === 'backgroundColor' && matchesProperty(c, 'backgroundImage', theme))
    && !(property === 'borderColor' && matchesProperty(c, 'borderWidth', theme));
}

interface ClassEditPlan {
  added: string;
  /** The class sets the edited property in the edited scope, so the edit replaces it. */
  replaces(c: string): boolean;
  /** The class sets any part of the edited property in the edited scope. */
  overlaps(c: string): boolean;
  /** A class starting with this static text (`bg-` in `bg-${tone}`) may set part of the edited property. */
  overlapsPartial(prefix: string): boolean;
}

function planClassEdit(classes: string[], property: string, value: any, breakpoint?: string, pseudoState?: string,
  theme: TailwindTheme = DEFAULT_THEME): ClassEditPlan {
  const variants = mutationVariants({ breakpoint, pseudoState }, [...theme.breakpoints.keys()]);
  const inScope = (token: string) => {
    const prefixes = splitClassVariants(token).slice(0, -1);
    return prefixes.length === variants.length && variants.every(variant => prefixes.includes(variant));
  };

  const scopedClasses = classes.filter(inScope);
  let finalValue = value;
  const valStr = String(value).trim();
  if (/^[+-]=/.test(valStr)) {
    const delta = valStr.slice(2).trim().replace(/px$/, '');
    const current = getExistingValue(scopedClasses, property, theme);
    if (!NUMBER.test(delta) || current === null) unsupportedValue(property, valStr);
    finalValue = current + (valStr[0] === '-' ? -Number(delta) : Number(delta));
  }

  const replaces = (c: string) => inScope(c) && (matchesProperty(c, property, theme)
    || property === 'translate' && theme.version === 4 && !!ALSO_SETS.translate.test(utilityName(c)));
  const prefix = COLOR_PREFIXES[property] || (property === 'fontSize' ? 'text-' : '');
  const existingTokens = prefix ? classes.filter(replaces).flatMap(c => classToken(c, prefix) ?? []) : [];
  const newClass = getNewClass(property, finalValue, theme, existingTokens);

  const retainedConflict = scopedClasses.find(c => {
    const name = utilityName(c);
    if (property === 'lineHeight' && LINE_HEIGHT_MODIFIER.test(name)) return matchesProperty(c, 'fontSize', theme);
    return (property === 'translate' || property === 'overflow' || property === 'borderRadius') &&
      !replaces(c) && !!ALSO_SETS[property]?.test(name);
  });
  if (retainedConflict) {
    throw new Error('UNSUPPORTED_OPERATION: ' + property + ' also depends on ' + retainedConflict + '. Edit that utility in source.');
  }
  const replaced = scopedClasses.filter(replaces);
  const explicitLeading = replaced.find(c => property === 'fontSize' && LINE_HEIGHT_MODIFIER.test(utilityName(c)));
  const leading = explicitLeading && utilityName(explicitLeading).match(LINE_HEIGHT_MODIFIER)?.[0];
  if (leading && !newClass.startsWith('text-')) {
    throw new Error('UNSUPPORTED_OPERATION: The font size shares a utility with line height.');
  }
  const important = replaced.find(c => /^!|!$/.test(splitClassVariants(c).at(-1)!));
  const replacement = newClass + (leading ?? '');
  const added = important
    ? splitClassVariants(important).at(-1)!.startsWith('!') ? '!' + replacement : replacement + '!'
    : replacement;

  const related = overlappingProperties(property);
  const relatedPrefixes = related.flatMap(p => [
    '[' + cssProperty(p) + ':',
    ...[SPACING_PREFIXES[p] || COLOR_PREFIXES[p] || OTHER_PREFIXES[p] || (p === 'fontSize' ? 'text-' : '')].filter(Boolean),
    ...Object.values(KEYWORDS[p] ?? {}),
  ]);
  const alsoSets = (c: string) => !!ALSO_SETS[property]?.test(utilityName(c).replace(/^-/, ''));
  return {
    added: [...(replaced.length ? splitClassVariants(replaced[0]).slice(0, -1) : variants), added].join(':'),
    replaces,
    overlaps: c => inScope(c)
      && (related.some(p => matchesProperty(c, p, theme)) || alsoSets(c) || mayBeColor(c, property, theme)),
    overlapsPartial: start => {
      const name = splitClassVariants(start).pop()!.replace(/^-/, '');
      return inScope(start) && (relatedPrefixes.some(p => name.startsWith(p) || p.startsWith(name)) || alsoSets(start));
    },
  };
}

const PANEL_PROPERTIES = [
  'width', 'height', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'display', 'flexDirection', 'flexWrap',
  'justifyContent', 'alignItems', 'rowGap', 'columnGap', 'flexGrow', 'flexShrink', 'flexBasis',
  'gridTemplateColumns', 'gridTemplateRows', 'gridAutoFlow', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'alignSelf', 'overflow', 'borderColor', 'borderWidth', 'borderStyle', 'borderTopLeftRadius',
  'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius', 'boxShadow', 'backgroundImage',
  'fontFamily', 'letterSpacing', 'fontStyle', 'textDecorationLine', 'translate', 'position',
  'top', 'right', 'bottom', 'left', 'fontSize', 'fontWeight', 'lineHeight', 'textAlign', 'color',
  'backgroundColor', 'borderRadius', 'opacity',
] as const;

export interface TailwindClassProperty {
  property: typeof PANEL_PROPERTIES[number];
  className: string;
  variants: string[];
  origin: 'literal' | 'expression' | 'cva-base' | 'cva-variant' | 'conditional';
}

function reportsProperty(className: string, property: TailwindClassProperty['property'], theme: TailwindTheme): boolean {
  if (matchesProperty(className, property, theme)) return true;
  const name = utilityName(className).replace(/^-/, '');
  if (property === 'lineHeight' && matchesProperty(className, 'fontSize', theme)) {
    return LINE_HEIGHT_MODIFIER.test(name);
  }
  if ((property === 'width' || property === 'height') && name.startsWith('size-')) {
    return matchesProperty(SPACING_PREFIXES[property] + name.slice(5), property, theme);
  }
  if (property === 'rowGap' || property === 'columnGap') return matchesProperty(className, 'gap', theme);
  if (property.startsWith('padding') || property.startsWith('margin')) {
    return overlappingProperties(property).some(other => other !== property && matchesProperty(className, other, theme))
      || !!ALSO_SETS[property]?.test(name);
  }
  if (/^border(?:Top|Bottom)(?:Left|Right)Radius$/.test(property)) {
    if (matchesProperty(className, 'borderRadius', theme)) return true;
    const corner = OTHER_PREFIXES[property].slice(8, 10);
    const side = name.match(/^rounded-([trbl])(?:-(.+))?$/);
    return !!side && corner.includes(side[1]) && matchesProperty(namedUtility(OTHER_PREFIXES[property], side[2] ?? ''), property, theme);
  }
  return !!ALSO_SETS[property]?.test(name) && (property !== 'translate' || theme.version !== 3);
}

/** Report statically identifiable utilities on the JSX element at a 1-based source location. */
export function tailwindClassProperties(code: string, line: number, column: number,
  theme: TailwindTheme = DEFAULT_THEME): TailwindClassProperty[] {
  const ast = babelParse(code, { sourceType: 'module', plugins: ['jsx', 'typescript'] });
  const result: TailwindClassProperty[] = [];
  const report = (className: string, origin: TailwindClassProperty['origin']) => {
    const variants = splitClassVariants(className).slice(0, -1);
    for (const property of PANEL_PROPERTIES) {
      if (reportsProperty(className, property, theme)) result.push({ property, className, variants, origin });
    }
  };
  traverse(ast, {
    JSXOpeningElement(path: { node: t.JSXOpeningElement; scope: BindingScope; stop(): void }) {
      const { loc, attributes } = path.node;
      if (loc?.start.line !== line || loc.start.column !== column - 1) return;
      for (const attr of attributes) {
        if (!t.isJSXAttribute(attr) || !t.isJSXIdentifier(attr.name, { name: 'className' })) continue;
        if (t.isStringLiteral(attr.value)) {
          attr.value.value.split(/\s+/).filter(Boolean).forEach(name => report(name, 'literal'));
        } else if (t.isJSXExpressionContainer(attr.value) && !t.isJSXEmptyExpression(attr.value.expression)) {
          for (const piece of readClassExpression(attr.value.expression, path.scope).pieces) {
            const origin = piece.cvaVariant ? 'cva-variant' : piece.condition ? 'conditional'
              : piece.shared ? 'cva-base' : 'expression';
            for (const token of piece.tokens) if (!token.partial) report(token.name, origin);
          }
        }
      }
      path.stop();
    },
  });
  return result;
}

/** The selected element and the file's authored names used for class suggestions. */
export function inspectJsxClasses(code: string, line: number, column: number) {
  const ast = tsxParser.parse(code);
  const usedClasses = new Set<string>();
  let staticClasses: string[] = [];
  let tag = '';
  let component = '';
  const imports = ast.program.body.flatMap(node => {
    if (!t.isImportDeclaration(node) || node.importKind === 'type') return [];
    const binding = node.specifiers.find(specifier => t.isImportDefaultSpecifier(specifier) || t.isImportNamespaceSpecifier(specifier));
    return [{ importPath: node.source.value, binding: binding?.local.name }];
  });
  traverse(ast, { JSXOpeningElement(path: NodePath<t.JSXOpeningElement>) {
    const classes = path.node.attributes.flatMap(attr => {
      if (!t.isJSXAttribute(attr) || !t.isJSXIdentifier(attr.name) || !['className', 'class'].includes(attr.name.name)) return [];
      if (t.isStringLiteral(attr.value)) return attr.value.value.split(/\s+/).filter(Boolean).map(name => ({ name, always: true }));
      if (!t.isJSXExpressionContainer(attr.value) || t.isJSXEmptyExpression(attr.value.expression)) return [];
      return readClassExpression(attr.value.expression, path.scope).pieces.flatMap(piece =>
        piece.tokens.filter(token => !token.partial).map(token => ({ name: token.name, always: !piece.condition && !piece.shared })));
    });
    classes.forEach(({ name }) => usedClasses.add(name));
    const start = path.node.loc?.start;
    if (start?.line !== line || start.column + 1 !== column) return;
    staticClasses = [...new Set(classes.filter(item => item.always).map(item => item.name))];
    const { name } = path.node;
    tag = code.slice(name.start!, name.end!);
    let ancestor: NodePath | null = path.parentPath;
    while (ancestor) {
      const node = ancestor.node;
      const id = t.isFunctionDeclaration(node) ? node.id
        : t.isVariableDeclarator(node) ? node.id
        : t.isFunctionExpression(node) ? node.id : null;
      if (t.isIdentifier(id) && /^[A-Z]/.test(id.name)) {
        component = id.name;
        break;
      }
      ancestor = ancestor.parentPath;
    }
  } });
  if (!tag) throw new Error(`NODE_NOT_FOUND: No JSX element exists at ${line}:${column}.`);
  return { staticClasses, usedClasses, tag, component, imports };
}

/** Whether a spread is the rest of an object that already took `name` out, as in `({ className, ...props })`. */
export function restWithout(spread: t.JSXSpreadAttribute, name: string, scope?: BindingScope): boolean {
  if (!t.isIdentifier(spread.argument)) return false;
  const rest = spread.argument.name;
  const binding = scope?.getBinding(rest);
  let pattern = binding?.constant ? binding.path?.node : null;
  if (t.isVariableDeclarator(pattern)) pattern = pattern.id;
  if (t.isAssignmentPattern(pattern)) pattern = pattern.left;
  if (!t.isObjectPattern(pattern)) return false;
  return pattern.properties.some(p => t.isRestElement(p) && t.isIdentifier(p.argument, { name: rest }))
    && pattern.properties.some(p => t.isObjectProperty(p) && !p.computed
      && (t.isIdentifier(p.key, { name }) || t.isStringLiteral(p.key, { value: name })));
}

function getStaticAttribute(opening: t.JSXOpeningElement, name: string, scope?: BindingScope): t.JSXAttribute | undefined {
  const attributes = opening.attributes.filter((attr): attr is t.JSXAttribute =>
    t.isJSXAttribute(attr) && t.isJSXIdentifier(attr.name, { name }));
  const attr = attributes[0];
  // A spread after the attribute overrides it; a written attribute goes last, after every spread.
  const position = attr ? opening.attributes.indexOf(attr) : -1;
  if (opening.attributes.some((spread, index) => t.isJSXSpreadAttribute(spread) && index > position
    && !restWithout(spread, name, scope))) {
    throw new Error(`UNSUPPORTED_OPERATION: ${name} may come from a spread attribute.`);
  }
  if (attributes.length > 1) {
    throw new Error(`UNSUPPORTED_OPERATION: ${name} has duplicate attributes.`);
  }
  return attr;
}

function classLiteral(attr?: t.JSXAttribute): t.StringLiteral | undefined {
  if (!attr) return undefined;
  if (t.isStringLiteral(attr.value)) return attr.value;
  if (t.isJSXExpressionContainer(attr.value) && t.isStringLiteral(attr.value.expression)) {
    return attr.value.expression;
  }
  throw new Error('UNSUPPORTED_OPERATION: className must be a static string literal.');
}

/**
 * Edit the classes of a cn/clsx/template/cva className. Only classes that always
 * apply are changed; an edit a condition or variant would override is refused.
 */
function mutateClassExpression(expression: t.Expression, property: string, value: any, breakpoint: string | undefined,
  pseudoState: string | undefined, theme: TailwindTheme, scope: BindingScope, variant?: VariantOption): void {
  if (property === 'className') throw new Error('UNSUPPORTED_OPERATION: Replacing every class needs a static className string.');
  const { pieces, prepend } = readClassExpression(expression, scope);
  if (variant) return mutateVariant(pieces, property, value, breakpoint, pseudoState, theme, variant);
  const always = pieces.filter(piece => !piece.condition);
  const plan = planClassEdit(always.flatMap(piece => piece.tokens.filter(token => !token.partial).map(token => token.name)),
    property, value, breakpoint, pseudoState, theme);
  const label = property.replace(/[A-Z]/g, letter => ' ' + letter.toLowerCase());
  for (const piece of pieces) {
    for (const token of piece.tokens) {
      if (token.prefix !== undefined && plan.overlapsPartial(token.prefix)) {
        throw new Error(`UNSUPPORTED_OPERATION: The ${label} depends on a class built at runtime (\`${token.prefix}…\`).`);
      }
      if (piece.condition && !token.partial && plan.overlaps(token.name)) {
        throw new Error(`UNSUPPORTED_OPERATION: The ${label} is also set ${piece.condition}. Edit that case in source.`);
      }
    }
  }
  const holders = always.filter(piece => piece.tokens.some(token => !token.partial && plan.replaces(token.name)));
  const locked = holders.find(piece => piece.lockedBy);
  if (locked) {
    throw new Error(`UNSUPPORTED_OPERATION: The ${label} comes from \`${locked.lockedBy}\`, which other code also uses. Edit it in source.`);
  }
  const target = holders.at(0)
    ?? always.find(piece => piece.canAdd && !piece.shared)
    ?? (prepend ? undefined : always.find(piece => piece.canAdd && !piece.lockedBy));
  if (!target && !prepend) {
    const lockedBy = always.find(piece => piece.lockedBy)?.lockedBy;
    throw new Error(t.isIdentifier(expression, { name: 'className' })
      ? 'UNSUPPORTED_OPERATION: The classes are passed in through `className`. Edit them where the component is used.'
      : lockedBy
        ? `UNSUPPORTED_OPERATION: The classes come from \`${lockedBy}\`, which other code also uses. Edit it in source.`
        : pieces.length
          ? 'UNSUPPORTED_OPERATION: Every class here depends on a condition, so there is no class string to add to.'
          : `UNSUPPORTED_OPERATION: The classes come from \`${generate(expression).code}\`, which Glide cannot edit.`);
  }
  // A prepended class comes before every other class, so one that sets part of the property would override it.
  const later = !target && always.flatMap(piece => piece.tokens)
    .find(token => !token.partial && plan.overlaps(token.name) && !plan.replaces(token.name));
  if (later) throw new Error(`UNSUPPORTED_OPERATION: The ${label} is also set by \`${later.name}\`, which would override the new class.`);
  for (const piece of always) piece.rewrite(c => !plan.replaces(c), piece === target ? plan.added : undefined);
  if (!target) prepend!(plan.added);
}

/**
 * Edit the class strings of one cva variant option, such as `size: "lg"`. Every
 * element using that option changes. Refused when a class outside the option
 * may win: one under a condition, in another variant group, or on the element itself.
 */
function mutateVariant(pieces: ClassPiece[], property: string, value: any, breakpoint: string | undefined,
  pseudoState: string | undefined, theme: TailwindTheme, variant: VariantOption): void {
  const own = pieces.filter(piece => piece.variant?.group === variant.group && piece.variant.option === variant.option);
  if (!own.length) throw new Error(`UNSUPPORTED_OPERATION: The \`${variant.group}\` variant has no "${variant.option}" class string.`);
  const plan = planClassEdit(own.flatMap(piece => piece.tokens.filter(token => !token.partial).map(token => token.name)),
    property, value, breakpoint, pseudoState, theme);
  const label = property.replace(/[A-Z]/g, letter => ' ' + letter.toLowerCase());
  for (const piece of pieces) {
    if (own.includes(piece) || piece.variant?.group === variant.group) continue;
    for (const token of piece.tokens) {
      if (token.prefix !== undefined && plan.overlapsPartial(token.prefix)) {
        throw new Error(`UNSUPPORTED_OPERATION: The ${label} depends on a class built at runtime (\`${token.prefix}…\`).`);
      }
      // The variant follows the cva base, so only other variants, conditions and the element's own classes can win.
      if (!token.partial && (piece.condition || !piece.shared) && plan.overlaps(token.name)) {
        throw new Error(`UNSUPPORTED_OPERATION: The ${label} is also set ${piece.condition ?? `by \`${token.name}\` on this element`}. Edit that case in source.`);
      }
    }
  }
  const target = own.find(piece => piece.tokens.some(token => !token.partial && plan.replaces(token.name)))
    ?? own.find(piece => piece.canAdd);
  if (!target) throw new Error(`UNSUPPORTED_OPERATION: The \`${variant.group}\` variant has no class string to add to.`);
  for (const piece of own) piece.rewrite(c => !plan.replaces(c), piece === target ? plan.added : undefined);
}

/** With `scope`, className may be a cn/clsx/template/cva expression; without it, only a string. */
function mutateClass(node: t.JSXElement, property: string, value: any, breakpoint?: string, pseudoState?: string,
  theme: TailwindTheme = DEFAULT_THEME, scope?: BindingScope, variant?: VariantOption): string {
  const openingEl = node.openingElement;
  const classAttr = getStaticAttribute(openingEl, 'className', scope);
  const expression = t.isJSXExpressionContainer(classAttr?.value) ? classAttr.value.expression : null;
  if (scope && expression && !t.isStringLiteral(expression) && !t.isJSXEmptyExpression(expression)) {
    mutateClassExpression(expression, property, value, breakpoint, pseudoState, theme, scope, variant);
    return '';
  }
  if (variant) throw new Error('UNSUPPORTED_OPERATION: Variant edits need a cva className.');
  const literal = classLiteral(classAttr);
  const existingVal = literal?.value ?? '';

  const newVal = updateClassString(existingVal, property, value, breakpoint, pseudoState, theme);

  // Change only the node selected by its source location.
  if (literal) {
    literal.value = newVal;
  } else {
    openingEl.attributes.push(
      t.jsxAttribute(t.jsxIdentifier('className'), t.stringLiteral(newVal))
    );
  }
  return newVal;
}

export interface JSXMutation extends MutationScope {
  line: number;
  column: number;
  hash?: string;
  change: StructuralChange & MutationScope & Partial<Omit<StylexChange, 'type'>> & { property?: string; value?: any; scope?: string; layoutPosition?: string; wholeLiteral?: boolean;
    removeEmptyAttribute?: boolean;
    /** Edit one cva variant option instead of the element's own classes. */
    variant?: VariantOption };
}

function jsxNodes(ast: any): t.JSXElement[] {
  const nodes: t.JSXElement[] = [];
  traverse(ast, { JSXElement(p: { node: t.JSXElement }) { nodes.push(p.node); } });
  return nodes;
}

/** Resolve all locations from the original source. Public columns start at one. */
export function transformJSXBatch(source: string, operations: JSXMutation[], options: {
  theme?: TailwindTheme;
  structureStyles?: (op: JSXMutation, tag: string, styles: Record<string, string>, existing: boolean) =>
    { className: string } | { binding: string; key: string } | undefined;
  refuseInline?: () => never;
} = {}) {
  const theme = options.theme ?? DEFAULT_THEME;
  const ast = recastParse(source, { parser: tsxParser });
  const nodes = jsxNodes(ast);
  // Scopes let class edits resolve `...props` and cva definitions.
  const scopes = new Map<t.JSXElement, BindingScope>();
  traverse(ast, { JSXElement(p: { node: t.JSXElement; scope: BindingScope }) { scopes.set(p.node, p.scope); } });
  // Recast expands leading tabs and normalizes line endings before parsing.
  // Resolve public coordinates and hashes against Babel's untouched input,
  // then pair the structure-identical trees by traversal order.
  const originalNodes = jsxNodes(babelParse(source, { sourceType: 'module', plugins: ['jsx', 'typescript'] }));
  const structural = operations.filter(op => structuralKinds.has(op.change?.type));
  // A move may end a transaction whose earlier edits only restyle layers, so one undo restores both.
  const movePrelude = new Set(['remove-style', 'stylex', 'append-class', 'append-module-class']);
  const restyleBeforeMove = structural.length === 1 && structural[0] === operations.at(-1)
    && ['reorder-sibling', 'reparent'].includes(structural[0].change.type)
    && operations.slice(0, -1).every(op => movePrelude.has(op.change?.type)
      || (op.change?.type === 'style' && (op.authoringRepresentation ?? op.change.authoringRepresentation) === 'tailwind'));
  if (structural.length && operations.length !== 1 && !restyleBeforeMove) {
    throw new Error('UNSUPPORTED_OPERATION: A structural action must have its own transaction.');
  }
  const resolve = (id: string): t.JSXElement => {
    const local = typeof id === 'string' && id.match(/^line:(\d+):col:(\d+)(?::([a-fA-F0-9]+))?$/);
    const full = typeof id === 'string' && id.match(/^.*?:(\d+):(\d+)(?::([a-fA-F0-9]+))?$/);
    const match = local || full;
    if (!match) throw new Error('INVALID_TARGET: An exact source reference is required.');
    const line = Number(match[1]), column = Number(match[2]) + (local ? 1 : 0);
    const index = originalNodes.findIndex(node => node.loc?.start.line === line && node.loc.start.column + 1 === column);
    if (index < 0) throw new Error('INVALID_TARGET: The referenced node does not exist.');
    if (match[3] && computeNodeHash(source.slice(originalNodes[index].start!, originalNodes[index].end!)) !== match[3]) throw new Error('STALE_NODE: The referenced node changed.');
    return nodes[index];
  };
  const targets = operations.map(op => {
    const node = originalNodes.find(n => n.loc?.start.line === op.line && n.loc.start.column === op.column - 1);
    if (!node) throw new Error(`NODE_NOT_FOUND: No JSX element exists at ${op.line}:${op.column}.`);
    if (op.hash && op.hash !== 'nohash' && computeNodeHash(source.slice(node.start!, node.end!)) !== op.hash) {
      throw new Error('STALE_NODE: Reference is stale. Read the file again.');
    }
    return nodes[originalNodes.indexOf(node)];
  });
  const stylexEdits = new Map<t.ObjectProperty, Set<string>>();
  operations.forEach((op, index) => {
    const scope = scopes.get(targets[index]);
    const change = { ...op.change, breakpoint: op.breakpoint ?? op.change.breakpoint,
      pseudoState: op.pseudoState ?? op.change.pseudoState,
      authoringRepresentation: op.authoringRepresentation ?? op.change.authoringRepresentation };
    const variants = mutationVariants(change, [...theme.breakpoints.keys()]);
    if (variants.length && !['class', 'multi-class', 'style', 'layout'].includes(change.type)) {
      throw new Error('UNSUPPORTED_OPERATION: This style scope needs an authored stylesheet.');
    }
    if (variants.length && change.type === 'style' && change.authoringRepresentation !== 'tailwind') {
      throw new Error('UNSUPPORTED_OPERATION: Scoped styles require Tailwind authoring.');
    }
    switch (change.type) {
      case 'prop': mutateProp(ast, targets[index], change.property, change.value, change.scope); break;
      case 'class':
        if (!change.property) throw new Error('INVALID_OPERATION: Class edits need a property.');
        if (change.authoringRepresentation === 'inline') mutateStyle(targets[index], { [change.property]: change.value }, scope);
        else mutateClass(targets[index], change.property, change.value, change.breakpoint, change.pseudoState, theme, scope, change.variant);
        break;
      case 'style':
        if (change.authoringRepresentation === 'tailwind') {
          for (const [property, value] of Object.entries(change.value || {})) mutateClass(targets[index], property, value, change.breakpoint, change.pseudoState, theme, scope, change.variant);
        } else mutateStyle(targets[index], change.value, scope);
        break;
      case 'stylex': {
        const { variable, key, styles, condition } = change;
        if (typeof variable !== 'string' || !variable || typeof key !== 'string' || !key
          || !styles || typeof styles !== 'object' || Array.isArray(styles)
          || !Object.keys(styles).length || Object.values(styles).some(value => value !== null && typeof value !== 'string')
          || (condition !== undefined && (!condition || typeof condition !== 'object' || Array.isArray(condition)
            || Object.entries(condition).some(([name, value]) => !['pseudo', 'media'].includes(name) || typeof value !== 'string' || !value.trim())))) {
          throw new Error('UNSUPPORTED_OPERATION: Expected a StyleX reference, style values, and optional media or pseudo condition.');
        }
        const refs = stylexSources(ast, targets[index].openingElement);
        const matches = refs.filter(ref => ref.variable === variable && ref.key === key);
        const ref = matches.find(ref => ref.editable && !ref.conditional);
        if (!ref) throw new Error(`UNSUPPORTED_OPERATION: ${matches[0]?.reason ?? 'The selected StyleX reference is unavailable.'}`);
        for (const [property, value] of Object.entries(styles)) {
          const entry = mutateStylex(ast, ref, property, value, condition);
          const properties = stylexEdits.get(entry) ?? new Set<string>();
          properties.add(property);
          stylexEdits.set(entry, properties);
        }
        break;
      }
      case 'remove-style':
        removeInlineStyles(targets[index], change.value, scope, change.removeEmptyAttribute === true);
        break;
      case 'append-class':
        appendLayerClass(targets[index], change.value, scope);
        break;
      case 'append-module-class':
        appendModuleClass(targets[index], change.value, scope);
        break;
      case 'layout': {
        const styles = layoutStyles(change.value, change.layoutPosition);
        if (variants.length || change.authoringRepresentation === 'tailwind') {
          if (change.authoringRepresentation !== 'tailwind') throw new Error('UNSUPPORTED_SCOPE: Scoped layout needs Tailwind authoring.');
          for (const [property, value] of Object.entries(styles)) mutateClass(targets[index], property, value, change.breakpoint, change.pseudoState, theme, scope, change.variant);
        } else mutateStyle(targets[index], styles, scope);
        break;
      }
      case 'position':
        if (!change.value || change.value.position !== 'relative' || Object.keys(change.value).some(key => !['position', 'left', 'top'].includes(key))) {
          throw new Error('UNSUPPORTED_OPERATION: Only relative flow-preserving offsets are supported.');
        }
        mutateStyle(targets[index], change.value, scope);
        break;
      case 'multi-class':
        if (!change.value || typeof change.value !== 'object' || Array.isArray(change.value)) throw new Error('INVALID_OPERATION: Expected class properties.');
        if (change.authoringRepresentation === 'inline') mutateStyle(targets[index], change.value, scope);
        else for (const [property, value] of Object.entries(change.value)) mutateClass(targets[index], property, value, change.breakpoint, change.pseudoState, theme, scope, change.variant);
        break;
      case 'text':
        if (typeof change.value !== 'string') throw new Error('INVALID_OPERATION: Text must be a string.');
        if (change.wholeLiteral && !hasWholeLiteralText(targets[index])) {
          throw new Error('UNSUPPORTED_OPERATION: Only text authored as one literal can be edited here.');
        }
        mutateText(targets[index], change.value);
        break;
      default:
        if (!structuralKinds.has(change.type)) throw new Error('UNSUPPORTED_OPERATION: This operation kind is not supported.');
        mutateStructure(ast, targets[index], change, resolve, options.structureStyles && ((node, styles) => {
          const name = node.openingElement.name;
          if (!t.isJSXIdentifier(name)) throw new Error('UNSUPPORTED_OPERATION: Structural styles require an intrinsic element.');
          const existing = node === targets[index];
          if (existing && change.styleTarget?.kind === 'tailwind') {
            for (const [property, value] of Object.entries(styles)) {
              mutateClass(node, property, value, undefined, undefined, theme, scope);
            }
            return;
          }
          const target = options.structureStyles!(op, name.name, styles, existing);
          if (!target) return;
          if ('binding' in target) appendModuleClass(node, target, scope);
          else appendLayerClasses(node, target.className, scope);
        }), options.refuseInline);
        if ((change.type === 'reparent' || change.type === 'reorder-sibling') && change.flow) {
          const styles: Record<string, string> = {};
          if (change.flow.position === true) styles.position = 'static';
          if (change.flow.translate === true) styles.translate = 'none';
          if (Object.keys(styles).length) {
            options.refuseInline?.();
            mutateStyle(targets[index], styles, scope);
          }
        }
    }
  });
  const code = stylexEdits.size ? printStylexEdits(source, ast, stylexEdits, printEdited) : printEdited(source, ast);
  const survivingNodes = jsxNodes(ast);
  const checked = babelParse(code, { sourceType: 'module', plugins: ['jsx', 'typescript'] });
  const locations: { line: number; column: number; hash: string }[] = [];
  traverse(checked, { JSXElement(p: { node: t.JSXElement }) {
    locations.push({ line: p.node.loc!.start.line, column: p.node.loc!.start.column + 1,
      hash: computeNodeHash(code.slice(p.node.start!, p.node.end!)) });
  } });
  if (locations.length !== survivingNodes.length) throw new Error('INVALID_OUTPUT: The printed JSX structure changed unexpectedly.');
  // Printing a changed node can move every following sibling and descendant.
  // Structure-preserving edits retain traversal order, so map every source node.
  return { code, removed: originalNodes.flatMap((node, index) => survivingNodes.includes(nodes[index]) ? [] : [{
    line: node.loc!.start.line, column: node.loc!.start.column + 1,
  }]), remaps: originalNodes.flatMap((node, index) => {
    const next = survivingNodes.indexOf(nodes[index]);
    if (next < 0) return [];
    return [{
    oldLine: node.loc!.start.line, oldColumn: node.loc!.start.column + 1,
    oldHash: computeNodeHash(source.slice(node.start!, node.end!)),
    newHash: locations[next].hash,
    newCoordinates: { line: locations[next].line, column: locations[next].column },
  }]; }) };
}

function literalTextSegment(child: t.JSXElement['children'][number]) {
  return (t.isJSXText(child) && child.value.trim() !== '')
    || (t.isJSXExpressionContainer(child) && t.isStringLiteral(child.expression));
}

function hasWholeLiteralText(node: t.JSXElement) {
  return node.children.filter(literalTextSegment).length === 1
    && node.children.every(child => literalTextSegment(child) || t.isJSXText(child)
      || (t.isJSXExpressionContainer(child) && t.isJSXEmptyExpression(child.expression)));
}

function mutateText(node: t.JSXElement, newText: string): void {
  const children: t.JSXElement['children'] = node.children;
  const candidates = children.filter(literalTextSegment);
  if (candidates.length !== 1) {
    throw new Error('UNSUPPORTED_OPERATION: Select one literal text segment. The element has no unique text target.');
  }
  const child = candidates[0];
  if (t.isJSXText(child)) {
    const index = children.indexOf(child);
    const [leadingWs, trailingWs] = formattingWhitespace(child.value, { before: index > 0, after: index < children.length - 1 });
    if (/[&<>{}\r\n]/.test(newText) || newText === '') {
      // A string expression preserves special characters and line breaks.
      const replacement = [
        ...(leadingWs ? [t.jsxText(leadingWs)] : []),
        t.jsxExpressionContainer(t.stringLiteral(newText)),
        ...(trailingWs ? [t.jsxText(trailingWs)] : []),
      ];
      children.splice(children.indexOf(child), 1, ...replacement);
    } else {
      child.value = leadingWs + newText + trailingWs;
    }
  } else if (t.isJSXExpressionContainer(child) && t.isStringLiteral(child.expression)) {
    child.expression.value = newText;
  }
}

function staticInlineStyles(node: t.JSXElement, scope?: BindingScope) {
  const attr = getStaticAttribute(node.openingElement, 'style', scope);
  if (!attr) return undefined;
  const value = attr.value;
  if (!t.isJSXExpressionContainer(value) || !t.isObjectExpression(value.expression)) {
    throw new Error('UNSUPPORTED_OPERATION: style must be a static object literal.');
  }
  const properties = new Map<string, { node: t.ObjectProperty; value: string }>();
  for (const prop of value.expression.properties) {
    if (!t.isObjectProperty(prop) || prop.computed || prop.shorthand
      || (!t.isIdentifier(prop.key) && !t.isStringLiteral(prop.key))
      || (!t.isStringLiteral(prop.value) && !t.isNumericLiteral(prop.value))) {
      throw new Error('UNSUPPORTED_OPERATION: style has a dynamic property, spread, or computed key.');
    }
    const key = t.isIdentifier(prop.key) ? prop.key.name : prop.key.value;
    if (properties.has(key)) throw new Error('UNSUPPORTED_OPERATION: style has duplicate properties.');
    properties.set(key, { node: prop, value: String(prop.value.value) });
  }
  return { attr, expression: value.expression, properties };
}

export function inspectInlineStyles(source: string, line: number, column: number) {
  const ast = babelParse(source, { sourceType: 'module', plugins: ['jsx', 'typescript'] });
  let result: { declarations: Record<string, string>; textEditable: boolean; staticClasses?: string[] } | undefined;
  traverse(ast, { JSXElement(path: { node: t.JSXElement; scope: BindingScope; stop(): void }) {
    const start = path.node.loc?.start;
    if (start?.line !== line || start.column + 1 !== column) return;
    const inline = staticInlineStyles(path.node, path.scope);
    const declarations = Object.fromEntries(Array.from(inline?.properties ?? [], ([key, prop]) => [key, prop.value]));
    result = { declarations, textEditable: hasWholeLiteralText(path.node) };
    if (inline) {
      try {
        const attr = getStaticAttribute(path.node.openingElement, 'className', path.scope);
        result.staticClasses = classLiteral(attr)?.value.split(/\s+/).filter(Boolean) ?? [];
      } catch { /* A dynamic className cannot be assumed to apply on every render. */ }
    }
    path.stop();
  } });
  if (!result) throw new Error(`NODE_NOT_FOUND: No JSX element exists at ${line}:${column}.`);
  return result;
}

export function findInlineStyleLocations(source: string) {
  const ast = babelParse(source, { sourceType: 'unambiguous', plugins: ['jsx', 'typescript'] });
  const items: { line: number; column: number; element: string; preview: string }[] = [];
  t.traverseFast(ast, node => {
    if (!t.isJSXOpeningElement(node) || !node.loc || node.name.start == null || node.name.end == null) return;
    const attr = node.attributes.find(item =>
      t.isJSXAttribute(item) && t.isJSXIdentifier(item.name, { name: 'style' }) && item.value);
    if (!attr || attr.start == null || attr.end == null) return;
    const snippet = source.slice(attr.start, Math.min(attr.start + 480, attr.end));
    items.push({
      line: node.loc.start.line, column: node.loc.start.column + 1,
      element: source.slice(node.name.start, Math.min(node.name.end, node.name.start + 120)),
      preview: snippet + (attr.end - attr.start > snippet.length ? '…' : ''),
    });
  });
  return items;
}

function removeInlineStyles(node: t.JSXElement, keys: unknown, scope?: BindingScope, removeEmptyAttribute = false) {
  if (!Array.isArray(keys) || !keys.length || keys.length > 64
      || keys.some(key => typeof key !== 'string' || !/^(?:[a-zA-Z][a-zA-Z0-9]*|--[a-zA-Z0-9_-]+)$/.test(key) || key.length > 128)) {
    throw new Error('INVALID_VALUE: At least one inline style key is required.');
  }
  const inline = staticInlineStyles(node, scope);
  if (!inline) return;
  const removed = new Set(keys.map(key => inline.properties.get(key)?.node));
  inline.expression.properties = inline.expression.properties.filter(prop => !t.isObjectProperty(prop) || !removed.has(prop));
  const opening = node.openingElement;
  // Keep the empty explicit value if removing it could expose a spread's style.
  const hasComments = [inline.attr, inline.expression].some((part: t.Node & { comments?: t.Comment[] }) =>
    part.comments?.length || part.leadingComments?.length || part.innerComments?.length || part.trailingComments?.length);
  if (removeEmptyAttribute && !inline.expression.properties.length && !opening.attributes.some(t.isJSXSpreadAttribute) && !hasComments) {
    opening.attributes = opening.attributes.filter(attr => attr !== inline.attr);
  }
}

function appendLayerClass(node: t.JSXElement, name: unknown, scope?: BindingScope) {
  if (typeof name !== 'string' || name.length > 127 || !/^[a-zA-Z_][\w-]*$/.test(name)) {
    throw new Error('INVALID_VALUE: Expected a simple layer class.');
  }
  appendLayerClasses(node, name, scope);
}

function appendLayerClasses(node: t.JSXElement, names: string, scope?: BindingScope) {
  const opening = node.openingElement;
  if (!t.isJSXIdentifier(opening.name) || !/^[a-z]/.test(opening.name.name)) {
    throw new Error('UNSUPPORTED_OPERATION: Choose an intrinsic JSX element to add a class.');
  }
  if (opening.attributes.some(attr => t.isJSXAttribute(attr) && t.isJSXIdentifier(attr.name, { name: 'class' }))) {
    throw new Error('UNSUPPORTED_OPERATION: Move styles manually on elements authored with a class attribute.');
  }
  const attr = getStaticAttribute(opening, 'className', scope);
  if (!attr) {
    opening.attributes.push(t.jsxAttribute(t.jsxIdentifier('className'), t.stringLiteral(names)));
    return;
  }
  const expression = t.isJSXExpressionContainer(attr.value) ? attr.value.expression : attr.value;
  if (!t.isExpression(expression)) throw new Error('UNSUPPORTED_OPERATION: className needs a class value.');
  if (t.isStringLiteral(expression)) {
    const literal = expression;
    const current = new Set(literal.value.split(/\s+/));
    const added = names.split(' ').filter(name => !current.has(name));
    if (added.length) literal.value = [literal.value.trimEnd(), ...added].filter(Boolean).join(' ');
    return;
  }
  const current = new Set(readClassExpression(expression, scope).pieces
    .filter(piece => !piece.condition && !piece.shared).flatMap(piece =>
      piece.tokens.filter(token => !token.partial).map(token => token.name)));
  const added = names.split(' ').filter(name => !current.has(name)).join(' ');
  if (added) appendClassExpression(attr, expression, t.stringLiteral(added));
}

function appendClassExpression(attr: t.JSXAttribute, expression: t.Expression, added: t.Expression) {
  if (t.isCallExpression(expression) && t.isIdentifier(expression.callee) && CLASS_HELPERS.has(expression.callee.name)) {
    expression.arguments.push(added);
    return;
  }
  const quasi = (text: string, tail = false) => t.templateElement({ cooked: text,
    raw: text.replace(/[\\`]|\$\{|\r/g, part => part === '\r' ? '\\r' : '\\' + part) }, tail);
  const template = t.isStringLiteral(expression)
    ? t.templateLiteral([quasi(expression.value.trimEnd() ? expression.value.trimEnd() + ' ' : ''), quasi('', true)], [added])
    : t.isStringLiteral(added)
      ? t.templateLiteral([quasi(''), quasi(' ' + added.value, true)], [expression])
      : t.templateLiteral([quasi(''), quasi(' '), quasi('', true)], [expression, added]);
  attr.value = t.jsxExpressionContainer(template);
}

function appendModuleClass(node: t.JSXElement, value: unknown, scope?: BindingScope) {
  const { binding, key } = (value ?? {}) as { binding?: unknown; key?: unknown };
  const specifier = typeof binding === 'string' ? scope?.getBinding(binding) : undefined;
  if (typeof binding !== 'string' || !specifier?.path.parentPath?.isImportDeclaration()
    || specifier.path.parentPath.node.importKind === 'type' || specifier.path.node.importKind === 'type') {
    throw new Error('INVALID_TARGET: The CSS Module binding must be imported and in scope.');
  }
  if (typeof key !== 'string' || !key || key.length > 127) throw new Error('INVALID_VALUE: Expected a CSS Module class key.');
  const opening = node.openingElement;
  const attr = getStaticAttribute(opening, 'className', scope);
  const identifier = t.isValidIdentifier(key, false);
  const member = t.memberExpression(t.identifier(binding), identifier ? t.identifier(key) : t.stringLiteral(key), !identifier);
  if (!attr) {
    opening.attributes.push(t.jsxAttribute(t.jsxIdentifier('className'), t.jsxExpressionContainer(member)));
    return;
  }
  const expression = t.isJSXExpressionContainer(attr.value) ? attr.value.expression : attr.value;
  if (!t.isExpression(expression)) throw new Error('UNSUPPORTED_OPERATION: className needs a class value.');
  const contains = (part: t.Node): boolean => {
    if (t.isTSAsExpression(part) || t.isTSNonNullExpression(part) || t.isTSSatisfiesExpression(part)
      || t.isParenthesizedExpression(part)) return contains(part.expression);
    if (t.isMemberExpression(part) && t.isIdentifier(part.object, { name: binding })) {
      return part.computed ? t.isStringLiteral(part.property, { value: key }) : t.isIdentifier(part.property, { name: key });
    }
    if (t.isCallExpression(part) && t.isIdentifier(part.callee) && CLASS_HELPERS.has(part.callee.name)) return part.arguments.some(contains);
    if (t.isTemplateLiteral(part)) return part.expressions.some((item, index) =>
      (index === 0 && !part.quasis[index].value.raw || /\s$/.test(part.quasis[index].value.raw))
      && (index === part.expressions.length - 1 && !part.quasis[index + 1].value.raw || /^\s/.test(part.quasis[index + 1].value.raw))
      && contains(item));
    return false;
  };
  if (contains(expression)) return;
  appendClassExpression(attr, expression, member);
}

function mutateStyle(node: t.JSXElement, styles: Record<string, string>, scope?: BindingScope): void {
  const inline = staticInlineStyles(node, scope);

  const newProperties = Object.entries(styles).map(([key, val]) => {
    return t.objectProperty(t.isValidIdentifier(key) ? t.identifier(key) : t.stringLiteral(key), t.stringLiteral(val));
  });

  if (inline) {
    const mergedProperties = Array.from(inline.properties.values(), prop => prop.node);
    const propertyIndex = (name: string) => mergedProperties.findIndex(p =>
      (t.isIdentifier(p.key) ? p.key.name : (p.key as t.StringLiteral).value) === name);
    for (const newProp of newProperties) {
      const keyName = t.isIdentifier(newProp.key) ? newProp.key.name : (newProp.key as t.StringLiteral).value;
      const idx = propertyIndex(keyName);
      const precedesFlex = ['flexBasis', 'flexGrow', 'flexShrink'].includes(keyName) && idx < propertyIndex('flex');
      if (idx !== -1 && !precedesFlex) {
        mergedProperties[idx].value = newProp.value;
      } else {
        // An authored flex shorthand later in the object would otherwise erase this longhand.
        if (idx !== -1) mergedProperties.splice(idx, 1);
        mergedProperties.push(newProp);
      }
    }
    inline.expression.properties = mergedProperties;
  } else {
    node.openingElement.attributes.push(
      t.jsxAttribute(
        t.jsxIdentifier('style'),
        t.jsxExpressionContainer(t.objectExpression(newProperties))
      )
    );
  }
}

export function updateClassName(
  sourceCode: string,
  line: number,
  column: number,
  property: string,
  value: any,
  breakpoint?: string,
  expectedHash?: string
): string {
  // Parse with babel for precise location/hash check
  const babelAst = babelParse(sourceCode, {
    sourceType: 'module',
    plugins: ['jsx', 'typescript'],
  });

  let babelTarget: any = null;
  traverse(babelAst, {
    JSXElement(path: any) {
      const loc = path.node.openingElement.loc;
      if (loc && loc.start.line === line && loc.start.column === column - 1) {
        babelTarget = path;
        path.stop();
      }
    },
  });

  if (!babelTarget) {
    throw new Error(`NODE_NOT_FOUND: JSX element not found at line ${line}, column ${column}`);
  }

  if (expectedHash && expectedHash !== 'nohash') {
    const currentSlice = sourceCode.slice(babelTarget.node.start, babelTarget.node.end);
    const currentHash = computeNodeHash(currentSlice);
    if (currentHash !== expectedHash) {
      throw new Error(`STALE_NODE: Reference is stale. Expected hash ${expectedHash}, got ${currentHash}`);
    }
  }

  // Now parse with recast for CST mutation and print
  const ast = recastParse(sourceCode, { parser: tsxParser });

  const target = jsxNodes(ast)[jsxNodes(babelAst).indexOf(babelTarget.node)];
  const newVal = mutateClass(target, property, value, breakpoint);

  const updatedSourceCode = printEdited(sourceCode, ast);

  validateTypeScript(updatedSourceCode);

  const newJSXCode = recastPrint(target).code;
  const confirmAst = recastParse(newJSXCode, { parser: tsxParser });
  let hasExpectedValue = false;
  traverse(confirmAst, {
    JSXOpeningElement(path: any) {
      const attr = path.node.attributes.find(
        (a: any) => a.type === 'JSXAttribute' && a.name.name === 'className'
      );
      if (attr && classLiteral(attr)?.value === newVal) {
        hasExpectedValue = true;
        path.stop();
      }
    }
  });
  if (!hasExpectedValue) {
    throw new Error('Round-trip validation failed: Target node attribute was not updated as expected.');
  }

  return updatedSourceCode;
}

export function updateJSXText(
  sourceCode: string,
  line: number,
  column: number,
  newText: string,
  expectedHash?: string
): string {
  // Parse with babel for precise location/hash check
  const babelAst = babelParse(sourceCode, {
    sourceType: 'module',
    plugins: ['jsx', 'typescript'],
  });

  let babelTarget: any = null;
  traverse(babelAst, {
    JSXElement(path: any) {
      const loc = path.node.openingElement.loc;
      if (loc && loc.start.line === line && loc.start.column === column - 1) {
        babelTarget = path;
        path.stop();
      }
    },
  });

  if (!babelTarget) {
    throw new Error(`NODE_NOT_FOUND: JSX element not found at line ${line}, column ${column}`);
  }

  if (expectedHash && expectedHash !== 'nohash') {
    const currentSlice = sourceCode.slice(babelTarget.node.start, babelTarget.node.end);
    const currentHash = computeNodeHash(currentSlice);
    if (currentHash !== expectedHash) {
      throw new Error(`STALE_NODE: Reference is stale. Expected hash ${expectedHash}, got ${currentHash}`);
    }
  }

  // Now parse with recast for CST mutation and print
  const ast = recastParse(sourceCode, { parser: tsxParser });

  const target = jsxNodes(ast)[jsxNodes(babelAst).indexOf(babelTarget.node)];
  mutateText(target, newText);

  const updatedSourceCode = printEdited(sourceCode, ast);

  validateTypeScript(updatedSourceCode);

  const newJSXCode = recastPrint(target).code;
  const confirmAst = recastParse(newJSXCode, { parser: tsxParser });
  let hasExpectedValue = false;
  traverse(confirmAst, {
    JSXText(path: any) {
      if (path.node.value.trim() === newText.trim()) {
        hasExpectedValue = true;
      }
    },
    StringLiteral(path: any) {
      if (path.node.value.trim() === newText.trim()) {
        hasExpectedValue = true;
      }
    }
  });
  if (!hasExpectedValue) {
    throw new Error('Round-trip validation failed: Target text content was not updated as expected.');
  }

  return updatedSourceCode;
}

export function updateJSXStyleProp(
  sourceCode: string,
  line: number,
  column: number,
  styles: Record<string, string>,
  expectedHash?: string
): string {
  // Parse with babel for precise location/hash check
  const babelAst = babelParse(sourceCode, {
    sourceType: 'module',
    plugins: ['jsx', 'typescript'],
  });

  let babelTarget: any = null;
  traverse(babelAst, {
    JSXElement(path: any) {
      const loc = path.node.openingElement.loc;
      if (loc && loc.start.line === line && loc.start.column === column - 1) {
        babelTarget = path;
        path.stop();
      }
    },
  });

  if (!babelTarget) {
    throw new Error(`NODE_NOT_FOUND: JSX element not found at line ${line}, column ${column}`);
  }

  if (expectedHash && expectedHash !== 'nohash') {
    const currentSlice = sourceCode.slice(babelTarget.node.start, babelTarget.node.end);
    const currentHash = computeNodeHash(currentSlice);
    if (currentHash !== expectedHash) {
      throw new Error(`STALE_NODE: Reference is stale. Expected hash ${expectedHash}, got ${currentHash}`);
    }
  }

  // Now parse with recast for CST mutation and print
  const ast = recastParse(sourceCode, { parser: tsxParser });

  const target = jsxNodes(ast)[jsxNodes(babelAst).indexOf(babelTarget.node)];
  mutateStyle(target, styles);

  const updatedSourceCode = printEdited(sourceCode, ast);

  validateTypeScript(updatedSourceCode);

  const newJSXCode = recastPrint(target).code;
  const confirmAst = recastParse(newJSXCode, { parser: tsxParser });
  let hasExpectedValue = false;
  traverse(confirmAst, {
    JSXAttribute(path: any) {
      if (path.node.name.name === 'style' && path.node.value.type === 'JSXExpressionContainer' && path.node.value.expression.type === 'ObjectExpression') {
        hasExpectedValue = true;
      }
    }
  });
  if (!hasExpectedValue) {
    throw new Error('Round-trip validation failed: Target style prop was not updated as expected.');
  }

  return updatedSourceCode;
}
