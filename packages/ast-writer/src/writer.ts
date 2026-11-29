import { parse as babelParse } from '@babel/parser';
import traverseModule from '@babel/traverse';
import _generate from '@babel/generator';
import * as t from '@babel/types';
import { parse as recastParse, print as recastPrint } from 'recast';
import { tsxParser } from './tsx-parser.js';
import { mutateStructure, structuralKinds, type StructuralChange } from './structure.js';
import { mutateProp } from './props.js';
import { layoutStyles } from './layout.js';
import { readClassExpression, type BindingScope, type ClassPiece, type VariantOption } from './class-expression.js';
import { spliceChanges } from './splice.js';
import { mutationVariants, splitClassVariants, defaultTailwindTheme, isColorValue, isFontSizeValue, colorToken,
  spacingToken, spacingTokenPx, fontSizeToken, lengthToPx, formattingWhitespace, computeNodeHash, type MutationScope, type TailwindTheme } from '@srivarsank/core';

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

const DEFAULT_THEME = defaultTailwindTheme();
const SPACING_PREFIXES: Record<string, string> = {
  marginLeft: 'ml-', marginRight: 'mr-', marginTop: 'mt-', marginBottom: 'mb-', margin: 'm-',
  paddingLeft: 'pl-', paddingRight: 'pr-', paddingTop: 'pt-', paddingBottom: 'pb-', padding: 'p-',
  paddingInline: 'px-', paddingBlock: 'py-', width: 'w-', height: 'h-', gap: 'gap-', rowGap: 'gap-y-',
};
const COLOR_PREFIXES: Record<string, string> = { color: 'text-', backgroundColor: 'bg-', borderColor: 'border-' };
const OTHER_PREFIXES: Record<string, string> = {
  opacity: 'opacity-', borderTopLeftRadius: 'rounded-tl-', borderTopRightRadius: 'rounded-tr-',
  borderBottomRightRadius: 'rounded-br-', borderBottomLeftRadius: 'rounded-bl-', borderWidth: 'border-',
};

/** Only classes positively identified as setting `property` match, so unknown classes survive an edit. */
function matchesProperty(c: string, property: string, theme: TailwindTheme = DEFAULT_THEME): boolean {
  const parts = splitClassVariants(c);
  const name = parts[parts.length - 1];
  const unsigned = name.replace(/^-/, '');

  switch (property) {
    case 'marginLeft': return unsigned.startsWith('ml-');
    case 'marginRight': return unsigned.startsWith('mr-');
    case 'marginTop': return unsigned.startsWith('mt-');
    case 'marginBottom': return unsigned.startsWith('mb-');
    case 'margin': return unsigned.split('-')[0] === 'm';
    case 'paddingLeft': return name.startsWith('pl-');
    case 'paddingRight': return name.startsWith('pr-');
    case 'paddingTop': return name.startsWith('pt-');
    case 'paddingBottom': return name.startsWith('pb-');
    case 'padding': return name.split('-')[0] === 'p';
    case 'paddingInline': return name.startsWith('px-');
    case 'paddingBlock': return name.startsWith('py-');
    case 'width': return name.startsWith('w-');
    case 'height': return name.startsWith('h-');
    case 'gap': return name.startsWith('gap-') && !name.startsWith('gap-y') && !name.startsWith('gap-x');
    case 'rowGap': return name.startsWith('gap-y-');
    case 'opacity': return name.startsWith('opacity-');
    case 'borderTopLeftRadius': return name.startsWith('rounded-tl');
    case 'borderTopRightRadius': return name.startsWith('rounded-tr');
    case 'borderBottomRightRadius': return name.startsWith('rounded-br');
    case 'borderBottomLeftRadius': return name.startsWith('rounded-bl');
    case 'flexDirection': return name === 'flex-row' || name === 'flex-col';
    case 'justifyContent': return name.startsWith('justify-') && !name.startsWith('justify-items-') && !name.startsWith('justify-self-');
    case 'alignItems': return name.startsWith('items-');
    case 'borderStyle': return ['border-solid', 'border-dashed', 'border-dotted', 'border-none'].includes(name);
    // `text-*` is a color or a font size depending on the theme; a class that is both stays put.
    case 'fontSize':
      return name.startsWith('text-') && isFontSizeValue(name.slice(5), theme) && !isColorValue(name.slice(5), theme);
    case 'textAlign':
      return ['text-left', 'text-center', 'text-right', 'text-justify', 'text-start', 'text-end'].includes(name);
    case 'color':
      return name.startsWith('text-') && isColorValue(name.slice(5), theme) && !isFontSizeValue(name.slice(5), theme);
    case 'backgroundColor':
      return name.startsWith('bg-') && isColorValue(name.slice(3), theme);
    case 'borderColor':
      return name.startsWith('border-') && isColorValue(name.slice(7), theme);
    case 'borderWidth':
      return name.startsWith('border-') && (/^border-\[\d+px\]$/.test(name) || /^border-\d+$/.test(name) || name === 'border');
    case 'position': return ['static','relative','absolute','fixed','sticky'].includes(name);
    case 'left': return name.startsWith('left-');
    case 'top': return name.startsWith('top-');
    case 'right': return name.startsWith('right-');
    case 'bottom': return name.startsWith('bottom-');
    default:
      return false;
  }
}

/** The token part of a matching class (`bg-primary/50` → `primary`). */
function classToken(c: string, prefix: string): string | null {
  const parts = splitClassVariants(c);
  const name = parts[parts.length - 1].replace(/^-/, '');
  if (!name.startsWith(prefix)) return null;
  const token = name.slice(prefix.length);
  return token.startsWith('[') ? null : token.split('/')[0];
}

/**
 * The class for `property: value`. Uses the theme's token when the value
 * equals one exactly; otherwise an arbitrary value. `existing` holds the tokens
 * this property already uses in the edited scope.
 */
function getNewClass(property: string, value: any, theme: TailwindTheme = DEFAULT_THEME, existing: string[] = []): string {
  const clean = String(value).trim().replace(/^["']|["']$/g, '');
  // Tailwind splits classes on whitespace; arbitrary values use underscores.
  const arbitraryValue = clean.replace(/\s+/g, '_');
  const isNumber = /^-?\d*\.?\d+$/.test(clean);

  switch (property) {
    case 'flexDirection':
      return clean === 'column' ? 'flex-col' : 'flex-row';
    case 'justifyContent':
      return `justify-${clean}`;
    case 'alignItems':
      return `items-${clean}`;
    case 'textAlign':
      return `text-${clean}`;
    case 'borderStyle':
      return `border-${clean}`;
    case 'position':
      return ['static','relative','absolute','fixed','sticky'].includes(clean) ? clean : 'relative';
    case 'left':
    case 'top':
    case 'right':
    case 'bottom': {
      let v = clean;
      if (/^-?\d+px$/.test(v)) v = v.slice(0, -2);
      return `${property}-[${v}px]`;
    }
  }

  const colorPrefix = COLOR_PREFIXES[property];
  if (colorPrefix) {
    const token = colorToken(clean, theme, existing);
    return token ? `${colorPrefix}${token}` : `${colorPrefix}[${arbitraryValue}]`;
  }

  const spacingPrefix = SPACING_PREFIXES[property];
  if (spacingPrefix) {
    const px = lengthToPx(clean);
    const token = px === null ? null : spacingToken(Math.abs(px), theme);
    if (token && px !== null && (px >= 0 || property.startsWith('margin'))) return `${px < 0 ? '-' : ''}${spacingPrefix}${token}`;
    return isNumber ? `${spacingPrefix}[${clean}px]` : `${spacingPrefix}[${arbitraryValue}]`;
  }

  if (property === 'fontSize') {
    // Font-size tokens also set line-height, so only stay on tokens when the element already uses one.
    const usesTokens = existing.some(token => theme.fontSizes.has(token));
    const px = lengthToPx(clean);
    const token = usesTokens && px !== null ? fontSizeToken(px, theme) : null;
    if (token) return `text-${token}`;
    return isNumber ? `text-[${clean}px]` : `text-[${arbitraryValue}]`;
  }

  const prefix = OTHER_PREFIXES[property];
  if (!prefix) return '';
  const val = /^\d+px$/.test(clean) ? clean.slice(0, -2) : arbitraryValue;
  if (property !== 'opacity' && /^\d+$/.test(val)) return `${prefix}[${val}px]`;
  return `${prefix}[${val}]`;
}

function getExistingValue(existingClasses: string, property: string, theme: TailwindTheme = DEFAULT_THEME): number {
  const classes = existingClasses.split(/\s+/).filter(Boolean);
  for (const c of classes) {
    if (matchesProperty(c, property, theme)) {
      const parts = splitClassVariants(c);
      const name = parts[parts.length - 1];

      const jitMatch = name.match(/-\[([-\d]+)(?:px)?\]$/);
      if (jitMatch) {
        return Number(jitMatch[1]);
      }

      const prefix = SPACING_PREFIXES[property];
      const token = prefix ? classToken(c, prefix) : null;
      const px = token === null ? null : spacingTokenPx(token, theme);
      if (px !== null) return name.startsWith('-') ? -px : px;
    }
  }
  return 0;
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
  if (!plan) return existingClasses;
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
  gap: /^gap-[xy]-/, rowGap: /^gap-(?!x-)/,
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
  const name = splitClassVariants(c).pop()!;
  if (!prefix || !name.startsWith(prefix) || NOT_COLOR[property].test(name)) return false;
  return !(property === 'color' && isFontSizeValue(name.slice(prefix.length), theme));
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
  theme: TailwindTheme = DEFAULT_THEME): ClassEditPlan | null {
  const variants = mutationVariants({ breakpoint, pseudoState }, [...theme.breakpoints.keys()]);
  const inScope = (token: string) => {
    const prefixes = splitClassVariants(token).slice(0, -1);
    return prefixes.length === variants.length && variants.every(variant => prefixes.includes(variant));
  };

  let finalValue = value;
  const valStr = String(value).trim();
  if (valStr.startsWith('+=') || valStr.startsWith('-=')) {
    const isNegative = valStr.startsWith('-=');
    const change = Number(valStr.slice(2).replace('px', ''));
    if (!isNaN(change)) {
      const current = getExistingValue(classes.filter(inScope).join(' '), property, theme);
      finalValue = isNegative ? (current - change) : (current + change);
    }
  }

  const replaces = (c: string) => inScope(c) && matchesProperty(c, property, theme);
  const prefix = COLOR_PREFIXES[property] || (property === 'fontSize' ? 'text-' : '');
  const existingTokens = prefix ? classes.filter(replaces).flatMap(c => classToken(c, prefix) ?? []) : [];
  const newClass = getNewClass(property, finalValue, theme, existingTokens);
  if (!newClass) return null;

  const related = overlappingProperties(property);
  const relatedPrefixes = related.flatMap(p => SPACING_PREFIXES[p] || COLOR_PREFIXES[p] || OTHER_PREFIXES[p]
    || (p === 'fontSize' ? 'text-' : []));
  const alsoSets = (c: string) => !!ALSO_SETS[property]?.test(splitClassVariants(c).pop()!.replace(/^-/, ''));
  return {
    added: [...variants, newClass].join(':'),
    replaces,
    overlaps: c => inScope(c)
      && (related.some(p => matchesProperty(c, p, theme)) || alsoSets(c) || mayBeColor(c, property, theme)),
    overlapsPartial: start => {
      const name = splitClassVariants(start).pop()!.replace(/^-/, '');
      return inScope(start) && (relatedPrefixes.some(p => name.startsWith(p)) || alsoSets(start));
    },
  };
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
  if (!plan) return;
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
  if (!plan) return;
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
  if (property !== 'className' && !getNewClass(property, value, theme)) {
    throw new Error(`UNSUPPORTED_OPERATION: No Tailwind authoring rule for ${property}.`);
  }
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
  change: StructuralChange & MutationScope & { property?: string; value?: any; scope?: string; layoutPosition?: string; wholeLiteral?: boolean;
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
export function transformJSXBatch(source: string, operations: JSXMutation[], options: { theme?: TailwindTheme } = {}) {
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
  if (operations.some(op => structuralKinds.has(op.change?.type)) && operations.length !== 1) {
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
      case 'remove-style':
        removeInlineStyles(targets[index], change.value, scope, change.removeEmptyAttribute === true);
        break;
      case 'append-class':
        appendLayerClass(targets[index], change.value, scope);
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
        mutateStructure(ast, targets[index], change, resolve);
        if ((change.type === 'reparent' || change.type === 'reorder-sibling') && change.flow) {
          const styles: Record<string, string> = {};
          if (change.flow.position === true) styles.position = 'static';
          if (change.flow.translate === true) styles.translate = 'none';
          if (Object.keys(styles).length) mutateStyle(targets[index], styles, scope);
        }
    }
  });
  const code = printEdited(source, ast);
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
  if (typeof name !== 'string' || !/^glide-layer-[a-f0-9]{12}$/.test(name)) {
    throw new Error('INVALID_VALUE: Expected a dedicated layer class.');
  }
  const opening = node.openingElement;
  if (!t.isJSXIdentifier(opening.name) || !/^[a-z]/.test(opening.name.name)) {
    throw new Error('UNSUPPORTED_OPERATION: Choose an intrinsic JSX element to add a class.');
  }
  if (opening.attributes.some(attr => t.isJSXAttribute(attr) && t.isJSXIdentifier(attr.name, { name: 'class' }))) {
    throw new Error('UNSUPPORTED_OPERATION: Move styles manually on elements authored with a class attribute.');
  }
  const attr = getStaticAttribute(opening, 'className', scope);
  const literal = classLiteral(attr);
  if (literal) {
    if (!literal.value.split(/\s+/).includes(name)) {
      literal.value = [literal.value.trimEnd(), name].filter(Boolean).join(' ');
    }
  } else opening.attributes.push(t.jsxAttribute(t.jsxIdentifier('className'), t.stringLiteral(name)));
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
