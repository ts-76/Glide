import { parse } from '@babel/parser';
import { traverseFast } from '@babel/types';
import MagicString from 'magic-string';
import { basename, resolve } from 'node:path';

export function stampJSX(code: string, filename: string, sourceAttribute: string) {
  const file = resolve(filename).replace(/\\/g, '/');
  const attributeFile = file.replace(/[&"<>\r\n\u2028\u2029]/g, char => `&#${char.charCodeAt(0)};`);
  const ast = parse(code, { sourceType: 'module', sourceFilename: file, plugins: ['jsx', 'typescript'] });
  const text = new MagicString(code);
  // MagicString advances lines on LF. Normalize other single-code-unit separators
  // for the map only, keeping offsets, authored source and runtime text intact.
  const mapSource = code.replace(/\r(?!\n)|[\u2028\u2029]/g, '\n');
  const mapText = mapSource === code ? text : new MagicString(mapSource);

  traverseFast(ast, node => {
    if (node.type !== 'JSXOpeningElement' || !node.loc) return;
    if (node.attributes.some(attr => attr.type === 'JSXAttribute' && attr.name.name === sourceAttribute)) return;
    const anchor = node.attributes.at(-1) ?? node.typeParameters ?? node.typeArguments ?? node.name;
    if (anchor.end == null) return;
    const { line, column } = node.loc.start;
    const stamp = ` ${sourceAttribute}="${attributeFile}:${line}:${column + 1}"`;
    text.appendLeft(anchor.end, stamp);
    if (mapText !== text) mapText.appendLeft(anchor.end, stamp);
  });

  const map = mapText.generateMap({ source: basename(file), includeContent: true, hires: true });
  map.sourcesContent = [code];
  return { code: text.toString(), map };
}
