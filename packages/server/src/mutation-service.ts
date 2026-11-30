import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { activeVariants, forwardsClassName, inspectUsage, cssModuleSources, listWorkspaceObjects, inspectInlineStyles, inspectJsxClasses, stylexPropertyValues, stylexSources, tailwindClassProperties, transformJSXBatch, updateClassString, type JSXMutation } from '@srivarsank/ast-writer';
import { generatedStylesheetReason, isGeneratedStylesheet, camelToKebab, kebabToCamel, lengthToPx, loadTailwindTheme, MAX_STAGED_FILES, MAX_STAGED_OPERATIONS, type AnnotationFileChange, type ComponentEditScopes, type SourcePreviewResult, type StylesheetCandidate, type StyleSources, type TailwindTheme } from '@srivarsank/core';
import { readAstroClassAt } from '@srivarsank/adapter-astro';
import { readSvelteClassAt } from '@srivarsank/adapter-svelte';
import { readVueClass } from '@srivarsank/adapter-vue';
import { parse } from '@babel/parser';
import type { HistoryStore } from './history-manager.js';
import { ProjectPaths } from './project-paths.js';
import { sourcePreview } from './source-preview.js';
import { inspectTemplateInlineStyles, isTemplateFile, transformTemplateBatch } from './template-mutations.js';
import { editableStylesheet, inspectCssRule, isTailwindEntry, listCssModuleRules, listModuleCompoundSelectors, parseStylesheet, stylesheetInsertionOffsets, stylesheetClassNames, transformCssRules, workspaceClassDeclarations, type CssRuleTarget } from './css-rule-mutations.js';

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
const inlineStyleDisabled = () => {
  throw new Error('INLINE_STYLE_DISABLED: Glide does not write style attributes. Edit a class or CSS rule instead.');
};
const moduleStylesheet = /\.module\.(?:css|scss)$/i;

function kebab(name: string) {
  return name.replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2').replace(/([a-z\d])([A-Z])/g, '$1-$2')
    .replace(/[^a-z\d]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase();
}

function suggestClass(tag: string, component: string, used: Set<string>, alternatives = 0) {
  const local = kebab(tag) || 'layer';
  const base = [kebab(component), local].filter(Boolean).join('-').slice(0, 100).replace(/-+$/, '');
  const key = local.replace(/-([a-z\d])/g, (_, part: string) => part.toUpperCase()).slice(0, 100);
  const available = (stem: string, separator: string) => {
    const names: string[] = [];
    for (let i = 1; names.length <= alternatives; i++) {
      const name = i === 1 ? stem : stem + separator + i;
      if (!used.has(name)) names.push(name);
    }
    return names;
  };
  const [className, ...classAlternatives] = available(base, '-');
  const [moduleKey, ...moduleAlternatives] = available(key, '');
  return { className, moduleKey, ...(alternatives && { classAlternatives, moduleAlternatives }) };
}

function cssModuleSelector(local: string): string {
  if (local === '-') return '.\\-';
  return '.' + local.replace(/^(-?)([0-9])|[^\w\u0080-\u{10ffff}-]/gu, (char, hyphen, digit) =>
    (hyphen ?? '') + '\\' + (digit ?? char).codePointAt(0)!.toString(16) + ' ');
}

function templateClasses(file: string, code: string, line: number, column: number) {
  const extension = path.extname(file).toLowerCase();
  let classes: string | null;
  try {
    classes = extension === '.vue' ? readVueClass(code, `vue:${line}:${column}`)
      : extension === '.svelte' ? readSvelteClassAt(code, line, column)
      : readAstroClassAt(code, line, column);
  } catch {
    return '';
  }
  return classes ?? '';
}

function templateClassProperties(classes: string, theme: TailwindTheme) {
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
        if (operations.some(op => !['style', 'layout', 'position', 'text', 'remove-style', 'append-class', 'append-module-class', 'css-rule', 'stylex'].includes(op.change?.type))) {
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

  private assertAuthoredStylesheet(file: string) {
    if (isGeneratedStylesheet(path.relative(this.projectRoot, file))) throw new Error(generatedStylesheetReason);
  }

  private assertWritableStylesheet(file: string) {
    this.assertAuthoredStylesheet(file);
    if (process.platform !== 'win32' && !(fs.statSync(file).mode & 0o222)) {
      throw new Error('INVALID_TARGET: The stylesheet is read-only.');
    }
    fs.accessSync(file, fs.constants.W_OK);
  }

  private dedicatedClassNames(globalNames: string[], moduleKeys: { name: string; file: string }[] = []): string[] {
    const composed = new Map<string, Set<string>>();
    const global = new Set(globalNames);
    const names = [...globalNames, ...moduleKeys.map(key => key.name)];
    const counts = new Map(names.filter(name => /^[a-z_][\w-]*$/i.test(name)).map(name => [name, 0]));
    if (!counts.size) return [];
    const pending = [this.projectRoot];
    let budget = 16 * 1024 * 1024;
    try {
      while (pending.length && counts.size) {
        const directory = pending.pop()!;
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const file = path.join(directory, entry.name);
          if (entry.name.startsWith('.') || entry.name === 'node_modules'
            || isGeneratedStylesheet(path.relative(this.projectRoot, file) + '/source.css')) continue;
          if (entry.isSymbolicLink()) return [];
          if (entry.isDirectory()) pending.push(file);
          else if (entry.isFile() && moduleStylesheet.test(entry.name)) {
            budget -= fs.statSync(file).size;
            if (budget < 0) return [];
            parseStylesheet(fs.readFileSync(file, 'utf8'), file).walkDecls('composes', declaration => {
              const [names, from] = declaration.value.trim().split(/\s+from\s+/);
              if (!/^[\w-]+(?:\s+[\w-]+)*$/.test(names)) return;
              const classNames = names.split(/\s+/);
              if (from === 'global') {
                for (const name of classNames) if (global.has(name)) counts.delete(name);
                return;
              }
              const relative = from?.match(/^(["'])(\.\.?\/.*?)\1$/)?.[2];
              if (from && !relative) return;
              const target = relative ? path.resolve(directory, relative) : file;
              const keys = composed.get(target) ?? new Set<string>();
              for (const name of classNames) keys.add(name);
              composed.set(target, keys);
            });
          } else if (entry.isFile() && /\.(?:[cm]?[jt]sx?|vue|svelte|astro|html|mdx)$/i.test(entry.name)) {
            budget -= fs.statSync(file).size;
            if (budget < 0) return [];
            // A token outside a class attribute is enough to make ownership uncertain.
            for (const token of fs.readFileSync(file, 'utf8').matchAll(/[\w-]+/g)) {
              const count = counts.get(token[0]);
              if (count === 0) counts.set(token[0], 1);
              else if (count === 1) counts.delete(token[0]);
            }
          }
        }
      }
    } catch { return []; }
    const shared = new Set(moduleKeys.filter(({ name, file }) => composed.get(file)?.has(name)).map(({ name }) => name));
    return [...counts].filter(([name, count]) => count === 1 && !shared.has(name)).map(([name]) => name);
  }

  private stylesheetCandidates(file: string, imports: ReturnType<typeof inspectJsxClasses>['imports'], used: Set<string>) {
    return imports.flatMap(({ importPath, binding }): StylesheetCandidate[] => {
      if (!/^\.\.?\//.test(importPath) || !/\.(?:css|scss|sass)$/i.test(importPath)) return [];
      const resolved = path.resolve(path.dirname(file), importPath);
      const candidate: StylesheetCandidate = {
        file: path.relative(this.projectRoot, resolved).split(path.sep).join('/'),
        module: moduleStylesheet.test(importPath),
        ...(binding && { binding }),
      };
      if (isGeneratedStylesheet(candidate.file)) return [{ ...candidate, reason: generatedStylesheetReason }];
      if (/\.sass$/i.test(resolved)) {
        candidate.reason = 'Indented .sass syntax is read-only.';
        return [candidate];
      }
      try {
        const canonical = this.resolveFile(resolved);
        if (!editableStylesheet.test(canonical) || fs.statSync(canonical).size > PREVIEW_SOURCE_BYTES) {
          throw new Error('The stylesheet type or size is unsupported.');
        }
        candidate.file = path.relative(this.projectRoot, canonical).split(path.sep).join('/');
        this.assertAuthoredStylesheet(canonical);
        const root = parseStylesheet(fs.readFileSync(canonical, 'utf8'), canonical);
        for (const name of stylesheetClassNames(root, canonical)) used.add(name);
        if (isTailwindEntry(root)) candidate.reason = 'Tailwind entry stylesheets cannot take a new rule.';
        else if (candidate.module && !binding) candidate.reason = 'The CSS Module requires an import binding.';
        else this.assertWritableStylesheet(canonical);
      } catch (error) {
        candidate.reason = error instanceof Error ? error.message : String(error);
      }
      return [candidate];
    });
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

  workspaceObjects(code: string, file: string) {
    const sourceDir = path.dirname(fs.realpathSync(file));
    const parsed = new Map<string, ReturnType<typeof parseStylesheet> | undefined>();
    const read = (candidate: string) => {
      if (!parsed.has(candidate)) {
        parsed.set(candidate, undefined);
        try {
          const canonical = this.resolveFile(candidate);
          this.assertAuthoredStylesheet(canonical);
          if (editableStylesheet.test(canonical) && fs.statSync(canonical).size <= PREVIEW_SOURCE_BYTES) {
            parsed.set(candidate, parseStylesheet(fs.readFileSync(canonical, 'utf8'), canonical));
          }
        } catch { /* Unavailable or unparseable styles have no source-only preview. */ }
      }
      return parsed.get(candidate);
    };
    function* globalSheets(dir: string): Iterable<string> {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch { return; }
      for (const entry of entries) {
        const candidate = path.join(dir, entry.name);
        if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules'
            && !isGeneratedStylesheet(candidate + '/style.css')) yield* globalSheets(candidate);
        else if (entry.isFile() && editableStylesheet.test(candidate) && !moduleStylesheet.test(candidate)
            && !isGeneratedStylesheet(candidate)) yield candidate;
      }
    }
    let globals: string[] | undefined;
    return listWorkspaceObjects(code, file, {
      theme: () => this.options.theme?.() ?? loadTailwindTheme(this.projectRoot),
      resolveStyles: ({ staticClasses, imports }, line, column) => {
        const styles: Record<string, string> = {};
        const imported = imports.filter(({ importPath }) => /^\.\.?\//.test(importPath) && editableStylesheet.test(importPath)
          && !moduleStylesheet.test(importPath)).map(({ importPath }) => path.resolve(sourceDir, importPath));
        const declarations = (sheet: string, selector: string) => {
          const root = read(sheet);
          return root ? workspaceClassDeclarations(root, selector, sheet) : [];
        };
        const apply = (values: ReturnType<typeof declarations>) => {
          for (const { prop, value } of values) styles[kebabToCamel(prop)] = value;
        };
        for (const name of staticClasses.filter(name => /^[-_a-z][\w-]*$/i.test(name))) {
          const selector = cssModuleSelector(name);
          const values = imported.flatMap(sheet => declarations(sheet, selector));
          if (values.length) apply(values);
          else {
            // Structural inserts can target a global stylesheet loaded by the app entry, outside this component.
            globals ??= [...globalSheets(this.projectRoot)];
            const matches = globals.map(sheet => declarations(sheet, selector)).filter(values => values.length);
            if (matches.length === 1) apply(matches[0]);
          }
        }
        for (const source of cssModuleSources(code, line, column)) {
          if (source.conditional || !source.editable) continue;
          apply(declarations(path.resolve(sourceDir, source.importPath), cssModuleSelector(source.local)));
        }
        return styles;
      },
    });
  }

  inspectCssRule(file: string, target: CssRuleTarget) {
    if (/\.sass$/i.test(file)) parseStylesheet('', file);
    return this.inspectSource(file, editableStylesheet, (code, _digest, canonical) => {
      this.assertAuthoredStylesheet(canonical);
      return inspectCssRule(code, target, canonical);
    });
  }

  inspectStylesheet(file: string) {
    if (/\.sass$/i.test(file)) parseStylesheet('', file);
    return this.inspectSource(file, editableStylesheet, (code, _digest, canonical) => {
      this.assertWritableStylesheet(canonical);
      const root = parseStylesheet(code, canonical);
      return { declarations: {}, classNames: [...stylesheetClassNames(root, canonical)],
        insertionOffsets: stylesheetInsertionOffsets(root) };
    });
  }

  inspectInlineStyles(file: string, target: { line: number; column: number; expectedDigest: string }) {
    return this.inspectSource(file, /\.(?:[jt]sx?|vue|svelte|astro|html)$/i, (code, digest, canonical) => {
      if (digest !== target?.expectedDigest) throw new Error('STALE_DIGEST: Reload the source and select the layer again.');
      return isTemplateFile(canonical) ? inspectTemplateInlineStyles(canonical, code, target.line, target.column)
        : inspectInlineStyles(code, target.line, target.column);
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
      const info = jsx ? inspectJsxClasses(code, line, column) : undefined;
      const literal = jsx ? '' : templateClasses(canonical, code, line, column);
      const staticClasses = info?.staticClasses ?? [...new Set(literal.split(/\s+/).filter(Boolean))];
      const used = info?.usedClasses ?? new Set(staticClasses);
      const stylesheets = info ? this.stylesheetCandidates(canonical, info.imports, used) : [];
      const tag = info?.tag ?? code.split(/\r?\n/)[line - 1]?.slice(column - 1).match(/^<([\w:.-]+)/)?.[1] ?? 'layer';
      const modules = jsx ? cssModuleSources(code, line, column) : [];
      const moduleKeys = modules.filter(ref => ref.editable && !ref.conditional)
        .map(ref => ({ name: ref.local, file: path.resolve(path.dirname(canonical), ref.importPath) }));
      const sources: Omit<StyleSources, 'digest'> = {
        tailwind: { available, version: theme.version, breakpoints,
          classes: jsx ? tailwindClassProperties(code, line, column, theme)
            : templateClassProperties(literal, theme) },
        staticClasses,
        dedicatedClasses: this.dedicatedClassNames(staticClasses, moduleKeys),
        stylesheets,
        suggestedClass: suggestClass(tag, info?.component ?? '', used, Math.floor(MAX_STAGED_OPERATIONS / 2)),
        editScopes: jsx && available ? this.inspectEditScopes(code, line, column, owners) : undefined,
        stylex: jsx ? stylexSources(code, line, column).map(ref => ({
          variable: ref.variable, key: ref.key, order: ref.order, conditional: ref.conditional,
          editable: ref.editable, reason: ref.reason, dedicated: ref.dedicated, values: stylexPropertyValues(code, ref),
        })) : [],
        cssModules: modules.map(({ importPath, ...ref }) => {
          const modulePath = path.resolve(path.dirname(canonical), importPath);
          const selector = cssModuleSelector(ref.local);
          try {
            const module = this.inspectSource(modulePath, moduleStylesheet, (source, _digest, moduleFile) => {
              const matches = modules.filter(item => item.editable && !item.conditional && item.importPath === importPath);
              const compounds = matches[0]?.local !== ref.local ? []
                : listModuleCompoundSelectors(source, moduleFile, matches.map(item => item.local));
              const rules = ref.editable ? listCssModuleRules(source, selector, moduleFile) : [];
              return { rules: [...rules, ...compounds.flatMap(selector =>
                listCssModuleRules(source, selector, moduleFile).map(rule => ({ ...rule, selector })))] };
            });
            return { ...ref, file: path.relative(this.projectRoot, module.file).split(path.sep).join('/'), selector, rules: module.rules };
          } catch (error) {
            return { ...ref, editable: false, reason: error instanceof Error ? error.message : String(error),
              file: path.relative(this.projectRoot, modulePath).split(path.sep).join('/'), selector, rules: [] };
          }
        }),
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
      const kind = op.change?.type;
      const representation = op.authoringRepresentation ?? op.change?.authoringRepresentation;
      if (!restorationContents && (kind === 'position' || (kind === 'style' || kind === 'layout') && representation !== 'tailwind'
        || (kind === 'class' || kind === 'multi-class') && representation === 'inline')) inlineStyleDisabled();
      if (!op.operationId || ids.has(op.operationId)) throw new Error('INVALID_OPERATION: Operation IDs must be unique.');
      ids.add(op.operationId);
      if (!Number.isInteger(op.line) || op.line < 1 || !Number.isInteger(op.column) || op.column < 1) {
        throw new Error('INVALID_TARGET: Source coordinates are missing.');
      }
      const file = this.resolveFile(op.filePath);
      if (editableStylesheet.test(file)) {
        this.assertAuthoredStylesheet(path.resolve(this.projectRoot, op.filePath.replaceAll('\\', '/')));
        this.assertWritableStylesheet(file);
      }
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
    const structuralRules = new Map<string, (CssRuleTarget & { property: string; value: string; createBase: boolean })[]>();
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
        if (!edits.length) continue;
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
      const structureStyles: NonNullable<NonNullable<Parameters<typeof transformJSXBatch>[2]>['structureStyles']> =
        (op, tag, styles, existing) => {
          const destination = op.change.styleTarget;
          if (!destination) return inlineStyleDisabled();
          if (destination.kind === 'tailwind') {
            const className = Object.entries(styles).reduce((classes, [property, value]) =>
              updateClassString(classes, property, value, undefined, undefined, theme), '');
            return { className };
          }
          if (destination.kind !== 'stylesheet' || typeof destination.file !== 'string') {
            throw new Error('INVALID_TARGET: Choose a stylesheet for the structural styles.');
          }
          const file = this.resolveFile(destination.file);
          this.assertAuthoredStylesheet(path.resolve(this.projectRoot, destination.file.replaceAll('\\', '/')));
          if (!editableStylesheet.test(file)) throw new Error('INVALID_TARGET: Choose a CSS or SCSS stylesheet.');
          this.assertWritableStylesheet(file);
          const candidateFile = path.relative(this.projectRoot, file).split(path.sep).join('/');
          const info = inspectJsxClasses(buffer.before, op.line, op.column);
          const candidates = this.stylesheetCandidates(buffer.file, info.imports, info.usedClasses);
          const candidate = candidates.find(item => item.file === candidateFile);
          const module = candidate?.module || moduleStylesheet.test(file);
          if (module && !candidate?.binding) throw new Error('INVALID_TARGET: The CSS Module must be imported with a binding.');
          if (!buffers.has(file)) {
            const stat = fs.statSync(file);
            if (stat.size > PREVIEW_SOURCE_BYTES) throw new Error('PREVIEW_LIMIT: The stylesheet is too large to edit.');
            const before = fs.readFileSync(file, 'utf8');
            buffers.set(file, { file, before, after: before, mode: stat.mode });
          }
          const css = buffers.get(file)!;
          const root = parseStylesheet(css.after, file);
          for (const name of stylesheetClassNames(root, file)) info.usedClasses.add(name);
          const rules = structuralRules.get(file) ?? [];
          for (const selector of [
            ...rules.map(rule => rule.selector),
            ...operations.filter((edit, index) => targets[index].file === file && edit.change.type === 'css-rule')
              .map(edit => edit.change.value.selector),
          ]) for (const [, name] of selector.matchAll(/\.([\w-]+)/g)) info.usedClasses.add(name);
          const parentNames = !existing ? [] : module
            ? cssModuleSources(buffer.before, op.line, op.column).filter(ref => ref.editable && !ref.conditional
              && path.resolve(path.dirname(buffer.file), ref.importPath) === file).map(ref => ref.local)
            : info.staticClasses.filter(name => /^[a-z_][\w-]*$/i.test(name));
          const matched = parentNames.filter(name => listCssModuleRules(css.after, cssModuleSelector(name), file)
            .some(rule => rule.media === null));
          const { className, moduleKey } = suggestClass(tag, info.component, info.usedClasses);
          const name = module ? moduleKey : className;
          const dedicated = (module ? this.dedicatedClassNames([], matched.map(name => ({ name, file })))
            : this.dedicatedClassNames(matched)).at(-1);
          const qualifier = matched.at(-1);
          const selector = dedicated ? cssModuleSelector(dedicated)
            : '.' + name + (qualifier ? cssModuleSelector(qualifier) : '');
          rules.push(...Object.entries(styles).map(([property, value], index) => ({
            selector, media: null, property: camelToKebab(property), value, createBase: !dedicated && index === 0,
          })));
          structuralRules.set(file, rules);
          if (dedicated) return;
          return module ? { binding: candidate!.binding!, key: moduleKey } : { className };
        };
      const transformed = isTemplateFile(buffer.file)
        ? transformTemplateBatch(buffer.file, buffer.before, edits.map(edit => ({
          ...edit, change: { ...edit.change, authoringRepresentation: edit.authoringRepresentation ?? edit.change.authoringRepresentation,
            breakpoint: edit.breakpoint ?? edit.change.breakpoint, pseudoState: edit.pseudoState ?? edit.change.pseudoState },
        })), theme)
        : transformJSXBatch(buffer.before, edits, { theme, structureStyles, refuseInline: inlineStyleDisabled });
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
    for (const [file, rules] of structuralRules) {
      const buffer = buffers.get(file)!;
      buffer.after = transformCssRules(buffer.after, rules, file);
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
        if (editableStylesheet.test(buffer.file)) this.assertWritableStylesheet(buffer.file);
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
