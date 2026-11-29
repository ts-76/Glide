import * as fs from 'node:fs';
import * as path from 'node:path';
import { findInlineStyleLocations } from '@srivarsank/ast-writer';
import type { InlineStyleFinding, InlineStyleScan } from '@srivarsank/core';
import { contentDigest } from './mutation-service.js';
import type { ProjectPaths } from './project-paths.js';

const extension = /\.(tsx|jsx|js)$/i;
const ignored = new Set(['node_modules', 'dist', 'build', 'coverage', 'vendor']);
const maxFileBytes = 512 * 1024;
export const maxScanBytes = 8 * 1024 * 1024;
const maxEntries = 20_000;
const maxFindings = 500;

function excluded(name: string) {
  return name.startsWith('.') || ignored.has(name.toLowerCase());
}

export function readInlineStyleFile(paths: ProjectPaths, file: string, byteBudget = maxFileBytes) {
  if (!extension.test(file) || file.length > 2048 || file.split('/').some(excluded)) {
    throw new Error('Choose a JSX source file from the scan.');
  }
  const absolute = paths.sourceFile(file);
  const relative = path.relative(paths.root, absolute).split(path.sep).join('/');
  const size = fs.statSync(absolute).size;
  if (relative !== file || size > maxFileBytes) {
    throw new Error('The source file is no longer available for scanning.');
  }
  if (size > byteBudget) return undefined;
  const bytes = fs.readFileSync(absolute);
  if (bytes.length > byteBudget || bytes.length > maxFileBytes) return undefined;
  const code = bytes.toString('utf8');
  const digest = contentDigest(code);
  const locations = code.includes('style') ? findInlineStyleLocations(code) : [];
  return { bytes: bytes.length, digest, items: locations.map(location => ({ file, digest, ...location })) };
}

export function scanInlineStyles(paths: ProjectPaths): InlineStyleScan {
  const items: InlineStyleFinding[] = [];
  let skipped = 0;
  let entries = 0;
  let remaining = maxScanBytes;
  const pending = [''];
  function result(limited: boolean): InlineStyleScan {
    items.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
    return { items, skipped, limited };
  }
  while (pending.length) {
    const folder = pending.pop()!;
    let dir: fs.Dir;
    try { dir = fs.opendirSync(path.join(paths.root, folder)); }
    catch { skipped++; continue; }
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (++entries > maxEntries) return result(true);
        if (excluded(entry.name)) continue;
        const file = folder ? folder + '/' + entry.name : entry.name;
        if (entry.isDirectory()) pending.push(file);
        if (!entry.isFile() || !extension.test(file)) continue;
        try {
          const source = readInlineStyleFile(paths, file, remaining);
          if (!source) return result(true);
          remaining -= source.bytes;
          items.push(...source.items.slice(0, maxFindings - items.length));
          if (items.length >= maxFindings) return result(true);
        } catch { skipped++; }
      }
    } finally { dir.closeSync(); }
  }
  return result(false);
}
