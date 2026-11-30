import { layoutStyles, updateClassString, type JSXMutation } from '@srivarsank/ast-writer';
import { camelToKebab, kebabToCamel, type TailwindTheme } from '@srivarsank/core';
import { listVueElements, readVueClass, readVueStyle, editVueStyle, updateVueSFCClass, updateVueSFCText } from '@srivarsank/adapter-vue';
import { listAstroElements, readAstroClassAt, readAstroStyleAt, setAstroClassAt, editAstroStyleAt, setAstroTextAt } from '@srivarsank/adapter-astro';
import { listSvelteElements, readSvelteClassAt, readSvelteStyleAt, setSvelteClassAt, editSvelteStyleAt, setSvelteTextAt } from '@srivarsank/adapter-svelte';
import postcss from 'postcss';

type Edit = Pick<JSXMutation, 'line' | 'column' | 'change'>;
type Remap = { oldLine: number; oldColumn: number; oldHash: string; newHash: string; newCoordinates: { line: number; column: number } };

/** How one template language finds an element by the position of its opening tag and rewrites it. */
interface TemplateWriter {
  label: string;
  list(code: string): { line: number; column: number }[];
  readClass(code: string, line: number, column: number): string | null;
  setClass(code: string, line: number, column: number, classes: string): string;
  readStyle(code: string, line: number, column: number): string | null;
  editStyle(code: string, line: number, column: number, edit: (value: string) => string | null): string;
  setText(code: string, line: number, column: number, text: string): string;
}

const vueId = (line: number, column: number) => `vue:${line}:${column}`;
const writers: Record<string, TemplateWriter> = {
  '.vue': { label: 'Vue', list: listVueElements,
    readClass: (code, line, column) => readVueClass(code, vueId(line, column)),
    setClass: (code, line, column, classes) => updateVueSFCClass(code, vueId(line, column), classes),
    readStyle: (code, line, column) => readVueStyle(code, vueId(line, column)),
    editStyle: (code, line, column, edit) => editVueStyle(code, vueId(line, column), edit),
    setText: (code, line, column, text) => updateVueSFCText(code, vueId(line, column), text) },
  '.svelte': { label: 'Svelte', list: listSvelteElements, readClass: readSvelteClassAt,
    setClass: setSvelteClassAt, readStyle: readSvelteStyleAt, editStyle: editSvelteStyleAt, setText: setSvelteTextAt },
  '.astro': { label: 'Astro', list: listAstroElements, readClass: readAstroClassAt,
    setClass: setAstroClassAt, readStyle: readAstroStyleAt, editStyle: editAstroStyleAt, setText: setAstroTextAt },
  // Plain HTML uses the same tag scanner; it has no expressions, so braces in text are literal.
  '.html': { label: 'HTML', list: listAstroElements, readClass: readAstroClassAt,
    setClass: setAstroClassAt, readStyle: readAstroStyleAt, editStyle: editAstroStyleAt,
    setText: (code, line, column, text) => setAstroTextAt(code, line, column, text, true) },
};

function writerFor(file: string): TemplateWriter | undefined {
  const extension = Object.keys(writers).find(item => file.toLowerCase().endsWith(item));
  return extension ? writers[extension] : undefined;
}

/** Whether edits to this file go through a template writer instead of the JSX writer. */
export function isTemplateFile(file: string): boolean {
  return !!writerFor(file);
}

function parseInlineDeclarations(style: string) {
  const unsupported = () => new Error('UNSUPPORTED_OPERATION: style must contain unambiguous CSS declarations.');
  let root;
  try { root = postcss.parse(`a{${style}}`); }
  catch { throw unsupported(); }
  const rule = root.first;
  if (root.nodes.length !== 1 || rule?.type !== 'rule' || rule.selector !== 'a') throw unsupported();
  const declarations = new Map<string, { key: string; node: postcss.Declaration }>();
  for (const node of rule.nodes) {
    if (node.type === 'comment') continue;
    if (node.type !== 'decl' || !/^(?:--[\w-]+|-?[a-z][\w-]*)$/i.test(node.prop)) throw unsupported();
    const name = node.prop.startsWith('--') ? node.prop : node.prop.toLowerCase();
    if (declarations.has(name)) throw unsupported();
    const key = name.startsWith('--') ? name : kebabToCamel(name);
    declarations.set(name, { key, node });
  }
  return { rule, declarations };
}

export function inspectTemplateInlineStyles(file: string, code: string, line: number, column: number) {
  const writer = writerFor(file)!;
  const style = writer.readStyle(code, line, column);
  if (style === null) throw new Error(`NODE_NOT_FOUND: No template element exists at ${line}:${column}.`);
  const { declarations } = parseInlineDeclarations(style);
  let staticClasses: string[] | undefined;
  try { staticClasses = writer.readClass(code, line, column)?.split(/\s+/).filter(Boolean); }
  catch { /* Keep style inspection available when className is dynamic. */ }
  let textEditable = true;
  try { writer.setText(code, line, column, 'Text'); }
  catch { textEditable = false; }
  return { declarations: Object.fromEntries([...declarations.values()].map(({ key, node }) =>
    [key, node.value + (node.important ? ' !important' : '')])),
  textEditable, staticClasses };
}

function removeTemplateStyles(style: string, keys: unknown, removeEmptyAttribute: boolean) {
  if (!Array.isArray(keys) || !keys.length || keys.length > 64
    || keys.some(key => typeof key !== 'string' || !/^(?:-?[a-zA-Z][\w-]*|--[\w-]+)$/.test(key) || key.length > 128)) {
    throw new Error('INVALID_VALUE: At least one inline style key is required.');
  }
  const { rule, declarations } = parseInlineDeclarations(style);
  for (const key of keys) declarations.get(declarations.has(key) ? key : camelToKebab(key))?.node.remove();
  if (!rule.nodes.length && removeEmptyAttribute) return null;
  const printed = rule.toString();
  return printed.slice(printed.indexOf('{') + 1, -1);
}

/** Apply class, style, layout and text edits to a Vue, Svelte, Astro or HTML template. Structural edits stay JSX-only. */
export function transformTemplateBatch(file: string, source: string, edits: Edit[], theme: TailwindTheme): { code: string; removed: never[]; remaps: Remap[] } {
  const writer = writerFor(file);
  if (!writer) throw new Error('UNSUPPORTED_OPERATION: Glide cannot save edits to this file type yet. Edit it in source.');
  const before = writer.list(source);
  let code = source;
  // Later positions first: an edit never moves a target that is still to come.
  const ordered = [...edits].sort((a, b) => b.line - a.line || b.column - a.column);
  for (const { line, column, change } of ordered) {
    if (!before.some(node => node.line === line && node.column === column)) {
      throw new Error(`NODE_NOT_FOUND: No template element exists at ${line}:${column}.`);
    }
    const readClass = () => writer.readClass(code, line, column) ?? '';
    const tailwind = (values: Record<string, unknown>) => {
      const current = readClass();
      let classes = current;
      for (const [property, value] of Object.entries(values)) {
        const next = updateClassString(classes, property, value, change.breakpoint, change.pseudoState, theme);
        if (property !== 'className') {
          const literal = writer.label === 'Vue' || writer.label === 'Svelte' ? /["&]/ : /"/;
          const previous = new Set(classes.split(/\s+/));
          if (next.split(/\s+/).some(token => !previous.has(token) && literal.test(token))) {
            throw new Error('UNSUPPORTED_OPERATION: The ' + property + ' utility would be escaped in this template.');
          }
        }
        classes = next;
      }
      if (classes !== current) code = writer.setClass(code, line, column, classes);
    };
    const values = change.value && typeof change.value === 'object' && !Array.isArray(change.value) ? change.value : null;
    if ((change as any).variant) throw new Error('UNSUPPORTED_OPERATION: Variant edits need a JSX cva className.');
    switch (change.type) {
      case 'class':
        if (!change.property) throw new Error('INVALID_OPERATION: Class edits need a property.');
        tailwind({ [change.property]: change.value });
        break;
      case 'multi-class':
        if (!values) throw new Error('INVALID_OPERATION: Expected class properties.');
        tailwind(values);
        break;
      case 'append-class': {
        const current = readClass();
        const name = change.value;
        if (typeof name !== 'string' || name.length > 127 || !/^[a-zA-Z_][\w-]*$/.test(name)) {
          throw new Error('INVALID_VALUE: Expected a simple layer class.');
        }
        if (!current.split(/\s+/).includes(name)) {
          code = writer.setClass(code, line, column, [current.trimEnd(), name].filter(Boolean).join(' '));
        }
        break;
      }
      case 'remove-style':
        code = writer.editStyle(code, line, column, style =>
          removeTemplateStyles(style, change.value, change.removeEmptyAttribute === true));
        break;
      case 'style':
        if (!values) throw new Error('INVALID_OPERATION: Expected style properties.');
        tailwind(values);
        break;
      case 'layout': {
        const styles = layoutStyles(change.value, change.layoutPosition);
        tailwind(styles);
        break;
      }
      case 'text':
        if (typeof change.value !== 'string') throw new Error('INVALID_OPERATION: Text must be a string.');
        code = writer.setText(code, line, column, change.value);
        break;
      default:
        throw new Error(`UNSUPPORTED_OPERATION: ${writer.label} templates do not support "${change.type}" edits yet. Edit this in source.`);
    }
  }
  const after = writer.list(code);
  if (after.length !== before.length) throw new Error('INVALID_OUTPUT: The template structure changed unexpectedly.');
  // Template stamps carry no content hash; a constant keeps remapped references parseable and consistent.
  return { code, removed: [], remaps: before.map((node, index) => ({
    oldLine: node.line, oldColumn: node.column, oldHash: '00000000', newHash: '00000000', newCoordinates: after[index] })) };
}
