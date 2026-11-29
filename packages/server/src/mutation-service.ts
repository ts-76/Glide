import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { activeVariants, forwardsClassName, inspectUsage, cssModuleSources, inspectInlineStyles, stylexPropertyValues, stylexSources, tailwindClassProperties, transformJSXBatch, type JSXMutation } from '@srivarsank/ast-writer';
import { lengthToPx, loadTailwindTheme, MAX_STAGED_FILES, MAX_STAGED_OPERATIONS, type AnnotationFileChange, type ComponentEditScopes, type SourcePreviewResult, type StyleSources, type TailwindTheme } from '@srivarsank/core';
import { readAstroClassAt } from '@srivarsank/adapter-astro';
import { readSvelteClassAt } from '@srivarsank/adapter-svelte';
import { readVueClass } from '@srivarsank/adapter-vue';
import { parse } from '@babel/parser';
import type { HistoryStore } from './history-manager.js';
import { ProjectPaths } from './project-paths.js';
import { sourcePreview } from './source-preview.js';
import { isTemplateFile, transformTemplateBatch } from './template-mutations.js';
import { editableStylesheet, inspectCssRule, listCssModuleRules, parseStylesheet, transformCssRules, type CssRuleTarget } from './css-rule-mutations.js';

export function contentDigest(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Windows refuses to replace a file that another process (the dev server's watcher, antivirus)
 * has open for a moment. Retry briefly, as graceful-fs does, instead of failing the edit.
 */
function retryBusy(rename: typeof fs.renameSync): typeof fs.renameSync {
  return (from, to) => {
    for (let attempt = 0; ; attempt++) {
      try { return rename(from, to); } catch (error: any) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) || attempt >= 40) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
  };
}

export interface MutationOperation extends Pick<JSXMutation, 'breakpoint' | 'pseudoState' | 'authoringRepresentation'> {
  operationId: string;
  filePath: string;
  expectedDigest: string;
  line: number;
  column: number;
  hash?: string;
  change: JSXMutation['change'];
}

export interface MutationResult {
  transactionId: string;
  success: boolean;
  changedFiles: { path: string; newDigest: string; revisionId: string }[];
  operationResults: { operationId: string; ok: boolean; error?: string }[];
  selectionRemaps: { oldSourceId: string; oldHash: string; newHash: string; newDigest: string;
    newCoordinates: { line: number; column: number } }[];
  error?: string;
  deletedSourceIds?: string[];
}

const PREVIEW_SOURCE_BYTES = 512 * 1024;
const DECLARATION_BYTES = 32 * 1024;

function cssModuleSelector(local: string): string {
  if (local === '-') return '.\\-';
  return '.' + local.replace(/^(-?)([0-9])|[^\w\u0080-\u{10ffff}-]/gu, (char, hyphen, digit) =>
    (hyphen ?? '') + '\\' + (digit ?? char).codePointAt(0)!.toString(16) + ' ');
}

function templateClassProperties(file: string, code: string, line: number, column: number, theme: TailwindTheme) {
  const extension = path.extname(file).toLowerCase();
  let classes: string | null;
  try {
    classes = extension === '.vue' ? readVueClass(code, `vue:${line}:${column}`)
      : extension === '.svelte' ? readSvelteClassAt(code, line, column)
      : readAstroClassAt(code, line, column);
  } catch {
    return [];
  }
  if (!classes) return [];
  // Feed the already extracted literal to the JSX utility classifier without reinterpreting it as code.
  const literal = JSON.stringify(classes);
  return tailwindClassProperties(`<div className={${literal}} />`, 1, 1, theme)
    .map(entry => ({ ...entry, origin: 'literal' as const }));
}

interface BufferState {
  file: string;
  before: string;
  after: string;
  mode: number;
  temporary?: string;
}

/** Apply edits in memory before any file write. */
export class MutationService {
  private queue: Promise<unknown> = Promise.resolve();
  private completed = new Map<string, { signature: string; result: MutationResult }>();
  readonly projectRoot: string;
  private paths: ProjectPaths;

  constructor(projectRoot: string, private readonly options: {
    rename?: typeof fs.renameSync;
    onPersist?: (diffs: { file: string; before: string; after: string }[], operations: MutationOperation[]) => void;
    /** Tailwind theme for class edits; defaults to the project's own theme. */
    theme?: () => TailwindTheme;
  } = {}) {
    this.paths = new ProjectPaths(projectRoot);
    this.projectRoot = this.paths.root;
  }

  execute(transactionId: string, operations: MutationOperation[]): Promise<MutationResult> {
    const run = this.queue.then(() => this.apply(transactionId, operations));
    this.queue = run.catch(() => undefined);
    return run;
  }

  preview(operations: MutationOperation[]): Promise<SourcePreviewResult> {
    const run = this.queue.then((): SourcePreviewResult => {
      try {
        if (!operations.length || operations.length > MAX_STAGED_OPERATIONS) {
          throw new Error(`PREVIEW_LIMIT: Review 1–${MAX_STAGED_OPERATIONS} edits at a time.`);
        }
        if (operations.some(op => !['style', 'text', 'remove-style', 'append-class', 'css-rule', 'stylex'].includes(op.change?.type))) {
          throw new Error('UNSUPPORTED_OPERATION: Review supports style and text edits.');
        }
        const { buffers } = this.prepare(operations, undefined, true);
        return { success: true, files: sourcePreview([...buffers.values()].map(buffer => ({
          ...buffer, file: path.relative(this.projectRoot, buffer.file).replace(/\\/g, '/'),
        }))) };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private replacementOperations(changes: AnnotationFileChange[]) {
    if (!changes.length || changes.length > MAX_STAGED_FILES
        || changes.reduce((size, change) => size + Buffer.byteLength(change.content), 0) > PREVIEW_SOURCE_BYTES) {
      throw new Error('PREVIEW_LIMIT: Review fewer or smaller source files.');
    }
    const files = new Set<string>();
    return changes.map((change, index): MutationOperation => {
      const filePath = this.resolveFile(change.file);
      if (files.has(filePath)) throw new Error('INVALID_OPERATION: A source file may appear only once.');
      files.add(filePath);
      return { operationId: String(index + 1), filePath, expectedDigest: change.expectedDigest,
        line: 1, column: 1, change: { type: 'replace-source' } };
    });
  }

  previewReplacements(changes: AnnotationFileChange[]): Promise<SourcePreviewResult> {
    const run = this.queue.then((): SourcePreviewResult => {
      try {
        const { buffers } = this.prepare(this.replacementOperations(changes), changes.map(change => change.content), true);
        return { success: true, files: sourcePreview([...buffers.values()].map(buffer => ({
          ...buffer, file: path.relative(this.projectRoot, buffer.file).replace(/\\/g, '/'),
        }))) };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  applyReplacements(transactionId: string, changes: AnnotationFileChange[]) {
    const run = this.queue.then(() => this.apply(transactionId, this.replacementOperations(changes), {
      contents: changes.map(change => change.content), signature: contentDigest(JSON.stringify(changes)),
    }));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private inspectSource<T extends object>(
    relativeFile: string, fileType: RegExp, read: (code: string, digest: string, file: string) => T,
  ) {
    const file = this.paths.sourceFile(relativeFile);
    if (!fileType.test(file)) throw new Error('UNSUPPORTED_OPERATION: Select a source file of the supported type.');
    if (fs.statSync(file).size > PREVIEW_SOURCE_BYTES) throw new Error('PREVIEW_LIMIT: The source file is too large to inspect.');
    const code = fs.readFileSync(file, 'utf8');
    if (Buffer.byteLength(code) > PREVIEW_SOURCE_BYTES) throw new Error('PREVIEW_LIMIT: The source file is too large to inspect.');
    const digest = contentDigest(code);
    const result = read(code, digest, file);
    const hasDeclarations = 'declarations' in result;
    if (Buffer.byteLength(JSON.stringify(hasDeclarations ? result.declarations : result)) > DECLARATION_BYTES) {
      throw new Error(`PREVIEW_LIMIT: The ${hasDeclarations ? 'declarations are' : 'style source is'} too large to inspect.`);
    }
    return { file, digest, ...result };
  }

  inspectCssRule(file: string, target: CssRuleTarget) {
    if (/\.sass$/i.test(file)) parseStylesheet('', file);
    return this.inspectSource(file, editableStylesheet, (code, _digest, canonical) => inspectCssRule(code, target, canonical));
  }

  inspectStylesheet(file: string) {
    if (/\.sass$/i.test(file)) parseStylesheet('', file);
    return this.inspectSource(file, editableStylesheet, () => ({ declarations: {} }));
  }

  inspectInlineStyles(file: string, target: { line: number; column: number; expectedDigest: string }) {
    return this.inspectSource(file, /\.[jt]sx?$/i, (code, digest) => {
      if (digest !== target?.expectedDigest) throw new Error('STALE_DIGEST: Reload the source and select the layer again.');
      return inspectInlineStyles(code, target.line, target.column);
    });
  }

  private inspectEditScopes(code: string, line: number, column: number, owners: unknown): ComponentEditScopes | undefined {
    if (!Array.isArray(owners) || !owners.length) return;
    const levels = owners.slice(0, 6);
    if (levels.some(owner => !owner || typeof owner.name !== 'string' || !owner.name || owner.name.length > 128
        || typeof owner.file !== 'string' || !Number.isInteger(owner.line) || owner.line < 1
        || !Number.isInteger(owner.column) || owner.column < 1
        || (owner.expectedDigest !== undefined && typeof owner.expectedDigest !== 'string'))) return;

    const props = levels[0].props;
    const variants = activeVariants(code, line, column, props && typeof props === 'object' && !Array.isArray(props) ? props : {});
    let obstruction = forwardsClassName(code, line, column) ? undefined : levels[0].name;
    const usages: ComponentEditScopes['usages'] = levels.map(({ name, file, line, column, expectedDigest }, index) => {
      const reason = obstruction && `<${obstruction}> does not forward className to this layer.`;
      const location = { name, file, line, column };
      try {
        const usage = this.inspectSource(file, /\.[jt]sx?$/i, (source, digest) => {
          if (expectedDigest !== undefined && digest !== expectedDigest) throw new Error('The usage source changed. Select the layer again.');
          return inspectUsage(source, line, column);
        });
        if (!usage.forwards) obstruction ??= levels[index + 1]?.name;
        return { ...location, file: usage.file.replaceAll('\\', '/'), expectedDigest: usage.digest, reason: reason || usage.reason };
      } catch {
        obstruction ??= levels[index + 1]?.name;
        return { ...location, reason: reason || 'The usage source is unavailable or has changed.' };
      }
    });
    return { component: levels[0].name, usages, variants };
  }

  inspectStyleSources(file: string, target: { line: number; column: number; expectedDigest: string }, owners?: unknown): StyleSources {
    const { line, column, expectedDigest } = target;
    const { digest, sources } = this.inspectSource(file, /\.(?:[jt]sx?|vue|svelte|astro|html)$/i, (code, digest, canonical) => {
      if (digest !== expectedDigest) throw new Error('STALE_DIGEST: Reload the source and select the layer again.');
      if (!Number.isInteger(line) || line < 1 || !Number.isInteger(column) || column < 1) {
        throw new Error('INVALID_TARGET: Source coordinates are missing.');
      }
      const theme = loadTailwindTheme(this.projectRoot);
      const available = theme.version !== null || ['js', 'cjs', 'mjs', 'ts', 'cts', 'mts'].some(extension =>
        fs.statSync(path.join(this.projectRoot, `tailwind.config.${extension}`), { throwIfNoEntry: false })?.isFile());
      const breakpoints = [...theme.breakpoints].flatMap(([name, value]) => {
        const minWidth = lengthToPx(value);
        return minWidth !== null && Number.isFinite(minWidth) ? [{ name, minWidth }] : [];
      }).sort((a, b) => a.minWidth - b.minWidth);
      const jsx = !isTemplateFile(canonical);
      const sources: Omit<StyleSources, 'digest'> = {
        tailwind: { available, version: theme.version, breakpoints,
          classes: jsx ? tailwindClassProperties(code, line, column, theme)
            : templateClassProperties(canonical, code, line, column, theme) },
        editScopes: jsx && available ? this.inspectEditScopes(code, line, column, owners) : undefined,
        stylex: jsx ? stylexSources(code, line, column).map(ref => ({
          variable: ref.variable, key: ref.key, order: ref.order, conditional: ref.conditional,
          editable: ref.editable, reason: ref.reason, values: stylexPropertyValues(code, ref),
        })) : [],
        cssModules: jsx ? cssModuleSources(code, line, column).map(({ importPath, ...ref }) => {
          const modulePath = path.resolve(path.dirname(canonical), importPath);
          const selector = cssModuleSelector(ref.local);
          const module = this.inspectSource(modulePath, /\.module\.(?:css|scss)$/i, (source, _digest, moduleFile) =>
            ({ rules: ref.editable ? listCssModuleRules(source, selector, moduleFile) : [] }));
          return { ...ref, file: path.relative(this.projectRoot, module.file).split(path.sep).join('/'), selector, rules: module.rules };
        }) : [],
      };
      return { sources };
    });
    return { digest, ...sources };
  }

  restoreHistory(transactionId: string, history: HistoryStore, action: 'undo' | 'redo' | number): Promise<MutationResult> {
    const run = this.queue.then(() => {
      const signature = `history:${JSON.stringify(action)}`;
      const previous = this.completed.get(transactionId);
      if (previous) {
        if (previous.signature !== signature) throw new Error('TRANSACTION_CONFLICT: This ID belongs to another request.');
        return previous.result;
      }
      const state = history.getState();
      const target = typeof action === 'number' ? action : action === 'undo' ? state.currentIndex - 1 : state.currentIndex + 1;
      // Undo at the start of history, or redo at its end, is a plain no-op for the user, not a history error.
      if (action === 'undo' && target < -1) throw new Error('NOTHING_TO_UNDO: Nothing to undo.');
      if (action === 'redo' && target >= state.stack.length) throw new Error('NOTHING_TO_REDO: Nothing to redo.');
      const plan = history.prepareRestore(target);
      const operations = plan.writes.map((diff, index): MutationOperation => ({
        operationId: `${transactionId}:${index}`, filePath: diff.file, expectedDigest: contentDigest(diff.before),
        line: 1, column: 1, change: { type: 'restore' },
      }));
      return this.apply(transactionId, operations, { contents: plan.writes.map(diff => diff.after), confirm: plan.confirm, signature });
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private resolveFile(file: string): string {
    if (/\.sass$/i.test(file)) parseStylesheet('', file);
    const resolved = this.paths.sourceFile(file);
    if (!/\.(tsx|jsx|ts|js|vue|svelte|astro|html|css|scss)$/i.test(resolved)) {
      throw new Error('UNSUPPORTED_OPERATION: Glide cannot save edits to this file type yet. Edit it in source.');
    }
    return resolved;
  }

  private prepare(operations: MutationOperation[], restorationContents?: string[], preview = false) {
    const buffers = new Map<string, BufferState>();
    let sourceBytes = 0;
    const ids = new Set<string>();
    const targets = operations.map(op => {
      if (!op.operationId || ids.has(op.operationId)) throw new Error('INVALID_OPERATION: Operation IDs must be unique.');
      ids.add(op.operationId);
      if (!Number.isInteger(op.line) || op.line < 1 || !Number.isInteger(op.column) || op.column < 1) {
        throw new Error('INVALID_TARGET: Source coordinates are missing.');
      }
      const file = this.resolveFile(op.filePath);
      let buffer = buffers.get(file);
      if (!buffer) {
        const stat = fs.statSync(file);
        if (editableStylesheet.test(file) && stat.size > PREVIEW_SOURCE_BYTES) {
          throw new Error('PREVIEW_LIMIT: The stylesheet is too large to edit.');
        }
        if (preview && (buffers.size >= MAX_STAGED_FILES || sourceBytes + stat.size > PREVIEW_SOURCE_BYTES)) {
          throw new Error('PREVIEW_LIMIT: Review fewer or smaller source files at a time.');
        }
        const before = fs.readFileSync(file, 'utf8');
        if (preview) sourceBytes += Buffer.byteLength(before);
        if (preview && sourceBytes > PREVIEW_SOURCE_BYTES) {
          throw new Error('PREVIEW_LIMIT: Review fewer or smaller source files at a time.');
        }
        buffer = { file, before, after: before, mode: stat.mode };
        buffers.set(file, buffer);
      }
      if (contentDigest(buffer.before) !== op.expectedDigest) {
        throw new Error(`STALE_DIGEST: File changed before operation ${op.operationId}.`);
      }
      return buffer;
    });
    const selectionRemaps: MutationResult['selectionRemaps'] = [];
    const deletedSourceIds: string[] = [];
    for (const buffer of buffers.values()) {
      const styleSheet = editableStylesheet.test(buffer.file);
      if (restorationContents) {
        buffer.after = restorationContents[targets.indexOf(buffer)];
        if (styleSheet) parseStylesheet(buffer.after, buffer.file);
        else if (!isTemplateFile(buffer.file)) parse(buffer.after, { sourceType: 'module', plugins: ['jsx', 'typescript'] });
        continue;
      }
      const edits = operations.filter((_, index) => targets[index] === buffer);
      if (styleSheet) {
        if (edits.some(edit => edit.change?.type !== 'css-rule')) {
          throw new Error('UNSUPPORTED_OPERATION: A stylesheet requires a rule edit.');
        }
        buffer.after = transformCssRules(buffer.before, edits.map(edit => edit.change.value), buffer.file);
        continue;
      }
      for (const edit of edits) {
        const change = edit.change;
        if (!change || typeof change.type !== 'string') throw new Error('INVALID_OPERATION: A change kind is required.');
        const refs = [change.source, change.parentId, change.siblingId, ...(change.sources || [])].filter(Boolean);
        for (const ref of refs) {
          if (typeof ref !== 'string') throw new Error('INVALID_TARGET: Invalid source reference.');
          if (/^line:[1-9]\d*:col:\d+(?::[a-fA-F0-9]+)?$/.test(ref)) continue;
          const match = ref.match(/^(.*?):\d+:\d+(?::[a-fA-F0-9]+)?$/);
          if (!match) throw new Error('INVALID_TARGET: Select an authored source element. A canvas selector is not a source reference.');
          // Windows paths may differ only in drive-letter/case spelling. Compare
          // resolved filesystem identities rather than their displayed strings.
          if (path.relative(this.resolveFile(match[1]), buffer.file) !== '') throw new Error('INVALID_TARGET: Structural references must belong to the same file.');
        }
      }
      const theme = this.options.theme?.() ?? loadTailwindTheme(this.projectRoot);
      const transformed = isTemplateFile(buffer.file)
        ? transformTemplateBatch(buffer.file, buffer.before, edits, theme)
        : transformJSXBatch(buffer.before, edits, { theme });
      buffer.after = transformed.code;
      if (preview) continue;
      const newDigest = contentDigest(buffer.after);
      const aliases = new Set([buffer.file, ...edits.map(edit => edit.filePath)].map(file => file.replace(/\\/g, '/')));
      for (const file of aliases) {
        deletedSourceIds.push(...transformed.removed.map(node => `${file}:${node.line}:${node.column}`));
        selectionRemaps.push(...transformed.remaps.map(remap => ({
          oldSourceId: `${file}:${remap.oldLine}:${remap.oldColumn}`,
          oldHash: remap.oldHash, newHash: remap.newHash,
          newDigest,
          newCoordinates: remap.newCoordinates,
        })));
      }
    }
    return { buffers, selectionRemaps, deletedSourceIds };
  }

  private apply(transactionId: string, operations: MutationOperation[], restoration?: {
    contents: string[]; confirm?: () => void; signature: string;
  }): MutationResult {
    const failure = (error: string): MutationResult => ({
      transactionId, success: false, error, changedFiles: [], selectionRemaps: [],
      operationResults: operations.map(op => ({ operationId: op.operationId, ok: false, error })),
    });
    let buffers = new Map<string, BufferState>();
    const written: BufferState[] = [];
    const rename = retryBusy(this.options.rename ?? fs.renameSync);
    try {
      if (!transactionId || !operations.length) throw new Error('INVALID_TRANSACTION: A transaction needs an ID and operations.');
      const signature = restoration?.signature || contentDigest(JSON.stringify(operations));
      const previous = this.completed.get(transactionId);
      if (previous) {
        if (previous.signature !== signature) throw new Error('TRANSACTION_CONFLICT: This ID belongs to another request.');
        return previous.result;
      }
      const prepared = this.prepare(operations, restoration?.contents);
      const { selectionRemaps, deletedSourceIds } = prepared;
      buffers = prepared.buffers;
      for (const buffer of buffers.values()) {
        if (buffer.after !== buffer.before) {
          buffer.temporary = path.join(path.dirname(buffer.file), `.glide-${randomUUID()}.tmp`);
          fs.writeFileSync(buffer.temporary, buffer.after, { encoding: 'utf8', flag: 'wx', mode: buffer.mode });
        }
      }
      const check = (buffer: BufferState) => {
        if (this.resolveFile(buffer.file) !== buffer.file || fs.readFileSync(buffer.file, 'utf8') !== buffer.before) {
          throw new Error('STALE_DIGEST: File changed before persistence.');
        }
      };
      for (const buffer of buffers.values()) check(buffer);
      for (const buffer of buffers.values()) {
        if (!buffer.temporary) continue;
        check(buffer);
        rename(buffer.temporary, buffer.file);
        buffer.temporary = undefined;
        written.push(buffer);
      }
      if (restoration?.confirm) restoration.confirm();
      else if (written.length) this.options.onPersist?.(written.map(({ file, before, after }) => ({ file, before, after })), operations);
      const result: MutationResult = {
        transactionId, success: true,
        changedFiles: written.map(buffer => ({ path: buffer.file, newDigest: contentDigest(buffer.after), revisionId: randomUUID() })),
        operationResults: operations.map(op => ({ operationId: op.operationId, ok: true })),
        selectionRemaps,
        deletedSourceIds,
      };
      this.completed.set(transactionId, { signature, result });
      // Results are kept only so a retried request gets the same answer; drop the oldest in a long session.
      if (this.completed.size > 200) this.completed.delete(this.completed.keys().next().value!);
      return result;
    } catch (error) {
      let reason = error instanceof Error ? error.message : String(error);
      for (const buffer of written.reverse()) {
        try {
          if (fs.readFileSync(buffer.file, 'utf8') !== buffer.after) {
            throw new Error('RECOVERY_CONFLICT: An external edit prevents rollback.');
          }
          const recovery = path.join(path.dirname(buffer.file), `.glide-${randomUUID()}.tmp`);
          fs.writeFileSync(recovery, buffer.before, { encoding: 'utf8', flag: 'wx', mode: buffer.mode });
          retryBusy(fs.renameSync)(recovery, buffer.file);
        } catch (rollbackError) {
          reason += ` ${String(rollbackError)}`;
        }
      }
      return failure(reason);
    } finally {
      for (const buffer of buffers.values()) {
        if (buffer.temporary && fs.existsSync(buffer.temporary)) fs.unlinkSync(buffer.temporary);
      }
    }
  }
}
