import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Annotation, AnnotationAnchor, AnnotationBatch, AnnotationFileChange, AnnotationResult,
  AnnotationViewport, InlineStyleReference } from '@srivarsank/core';
import { contentDigest, type MutationService } from './mutation-service.js';
import { maxScanBytes, readInlineStyleFile, scanInlineStyles } from './inline-style-scan.js';
import { ProjectPaths } from './project-paths.js';

export type { Annotation, AnnotationAnchor, AnnotationBatch, AnnotationFileChange, AnnotationResult };
type BatchRecord = Omit<AnnotationBatch, 'annotations'> & { ids: string[]; approved?: boolean; inlineSelection?: string };
interface WorkspaceAnnotations {
  version: 1;
  annotations: Annotation[];
  batches: BatchRecord[];
}

const maxSourceBytes = 512 * 1024;
const maxStorageBytes = 32 * 1024 * 1024;
const digestPattern = /^[0-9a-f]{64}$/;
const editableFile = /\.(tsx|jsx|ts|js|css|html)$/i;

export class AnnotationStore {
  readonly projectId: string;
  private readonly paths: ProjectPaths;
  private readonly stateFile: string;
  private readonly applying = new Set<string>();

  constructor(root: string, private readonly mutations: MutationService, stateDirectory?: string) {
    this.paths = new ProjectPaths(root);
    this.projectId = contentDigest(this.paths.root).slice(0, 24);
    this.stateFile = path.join(stateDirectory ?? this.paths.root, '.glide-annotations.json');
  }

  private load(): WorkspaceAnnotations {
    const stat = fs.lstatSync(this.stateFile, { throwIfNoEntry: false });
    if (!stat) return { version: 1, annotations: [], batches: [] };
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxStorageBytes) {
      throw new Error('Invalid annotation storage file.');
    }
    const fd = fs.openSync(this.stateFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let state: WorkspaceAnnotations;
    try { state = JSON.parse(fs.readFileSync(fd, 'utf8')); }
    finally { fs.closeSync(fd); }
    if (state.version !== 1 || !Array.isArray(state.annotations) || !Array.isArray(state.batches)) {
      throw new Error('Unrecognized annotation storage format.');
    }
    return state;
  }

  private lock(file: string) {
    try { return fs.openSync(file, 'wx', 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat || !stat.isFile() || stat.nlink !== 1 || stat.size > 14) {
        throw new Error('Another editor is saving annotations. Try again.');
      }
      if (Date.now() - stat.mtimeMs > 60_000) {
        const owner = Number(fs.readFileSync(file, 'utf8'));
        let abandoned = owner === 0;
        if (Number.isSafeInteger(owner) && owner > 0) {
          try { process.kill(owner, 0); }
          catch (error) { abandoned = (error as NodeJS.ErrnoException).code === 'ESRCH'; }
        }
        const current = fs.lstatSync(file, { throwIfNoEntry: false });
        if (abandoned && current?.ino === stat.ino && current.mtimeMs === stat.mtimeMs) {
          fs.unlinkSync(file);
          return fs.openSync(file, 'wx', 0o600);
        }
      }
      throw new Error('Another editor is saving annotations. Try again.');
    }
  }

  private change<T>(update: (state: WorkspaceAnnotations) => T): T {
    const lock = this.stateFile + '.lock';
    const temporary = this.stateFile + '.' + randomUUID() + '.tmp';
    const handle = this.lock(lock);
    try {
      fs.writeFileSync(handle, String(process.pid));
      const state = this.load();
      const result = update(state);
      const data = JSON.stringify(state);
      if (Buffer.byteLength(data) > maxStorageBytes) throw new Error('Annotation storage is full.');
      fs.writeFileSync(temporary, data, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, this.stateFile);
      return result;
    } finally {
      fs.rmSync(temporary, { force: true });
      fs.closeSync(handle);
      fs.rmSync(lock, { force: true });
    }
  }

  private text(value: unknown, maximum: number) {
    if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
      throw new Error('Enter text up to ' + maximum + ' characters.');
    }
    return value.trim();
  }

  private relativeSource(file: string) {
    const absolute = this.paths.sourceFile(file);
    const relative = path.relative(this.paths.root, absolute).replace(/\\/g, '/');
    if (relative.split('/').some(segment => segment.startsWith('.'))) throw new Error('Source file is outside the annotation scope.');
    return { absolute, relative };
  }

  private anchor(anchor: AnnotationAnchor): AnnotationAnchor {
    if (typeof anchor?.url !== 'string' || !/^\/(?!\/)/.test(anchor.url) || anchor.url.length > 2048
        || ![anchor.x, anchor.y, anchor.viewportWidth, anchor.viewportHeight].every(Number.isFinite)
        || Math.abs(anchor.x) > 1e7 || Math.abs(anchor.y) > 1e7
        || anchor.viewportWidth <= 0 || anchor.viewportHeight <= 0
        || anchor.viewportWidth > 10000 || anchor.viewportHeight > 10000) {
      throw new Error('Choose a valid location on the canvas.');
    }
    let source: string | undefined;
    const match = typeof anchor.source === 'string' && anchor.source.match(/^(.*?):(\d+:\d+(?::[0-9a-f]+)?)$/i);
    if (match) source = this.relativeSource(match[1]).relative + ':' + match[2];
    if (anchor.kind === 'source' && !source) throw new Error('Choose a valid source location.');
    return { url: new URL(anchor.url, 'http://localhost').pathname, x: anchor.x, y: anchor.y,
      viewportWidth: anchor.viewportWidth, viewportHeight: anchor.viewportHeight, source,
      ...(anchor.kind === 'source' && { kind: anchor.kind }),
      label: typeof anchor.label === 'string' ? anchor.label.trim().slice(0, 200) : undefined };
  }

  list() { return this.load().annotations; }

  scanInlineStyles() { return scanInlineStyles(this.paths); }

  submitInlineStyles(batchId: string, targets: InlineStyleReference[], viewport: AnnotationViewport) {
    const locations = targets.map(({ file, line, column }) => `${file}:${line}:${column}`);
    if (!locations.length || locations.length > 100 || new Set(locations).size !== locations.length) {
      throw new Error('Select 1–100 distinct inline styles per request.');
    }
    const signature = contentDigest(JSON.stringify(targets));
    return this.change(state => {
      const existing = state.batches.find(batch => batch.id === batchId);
      if (existing) {
        if (existing.inlineSelection !== signature) throw new Error('The selection has changed. Send a new batch.');
        return { batchId };
      }
      const files = new Map<string, NonNullable<ReturnType<typeof readInlineStyleFile>>>();
      let remaining = maxScanBytes;
      const notes = targets.map(({ file, line, column, digest }, index): Annotation => {
        let source = files.get(file);
        if (!source) {
          source = readInlineStyleFile(this.paths, file, remaining);
          if (!source) throw new Error('Select inline styles from fewer source files.');
          files.set(file, source);
          remaining -= source.bytes;
        }
        const style = source.digest === digest && source.items.find(item => item.line === line && item.column === column);
        if (!style) throw new Error('An inline style changed after the scan. Rescan before sending.');
        return {
          id: randomUUID(), batchId, status: 'queued',
          anchor: this.anchor({ ...viewport, x: 0, y: 0, kind: 'source',
            source: locations[index], label: `<${style.element}>` }),
          text: `Review the inline style at ${locations[index]}. Move it into a suitable CSS rule where safe, preserving responsive behavior. Keep values that must stay dynamic and explain why. Return proposed changes for review.\n\n${style.preview}`,
        };
      });
      state.annotations.push(...notes);
      state.batches.push({ id: batchId, createdAt: new Date().toISOString(),
        ids: notes.map(note => note.id), inlineSelection: signature });
      return { batchId };
    });
  }

  create(text: string, anchor: AnnotationAnchor) {
    const note: Annotation = { id: randomUUID(), text: this.text(text, 4000), anchor: this.anchor(anchor), status: 'draft' };
    return this.change(state => { state.annotations.push(note); return note; });
  }

  private draft(state: WorkspaceAnnotations, id: string) {
    const note = state.annotations.find(item => item.id === id);
    if (!note || note.status !== 'draft') throw new Error('Only unsent annotations can be changed.');
    return note;
  }

  edit(id: string, text: string) {
    this.change(state => { this.draft(state, id).text = this.text(text, 4000); });
  }

  remove(id: string) {
    this.change(state => { state.annotations.splice(state.annotations.indexOf(this.draft(state, id)), 1); });
  }

  submit(ids: string[]) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || new Set(ids).size !== ids.length) {
      throw new Error('Select 1–100 distinct annotations per request.');
    }
    return this.change(state => {
      const notes = ids.map(id => state.annotations.find(note => note.id === id));
      const existing = notes[0]?.batchId;
      if (existing && notes.every(note => note?.batchId === existing)
          && state.batches.find(batch => batch.id === existing)?.ids.length === ids.length) return { batchId: existing };
      const batchId = randomUUID();
      for (const id of ids) Object.assign(this.draft(state, id), { status: 'queued', batchId });
      state.batches.push({ id: batchId, createdAt: new Date().toISOString(), ids });
      return { batchId };
    });
  }

  private record(state: WorkspaceAnnotations, id: string) {
    const batch = state.batches.find(record => record.id === id);
    if (!batch) throw new Error('Annotation batch was not found.');
    return batch;
  }

  private describe(state: WorkspaceAnnotations, { ids, approved: _approved, inlineSelection: _selection, ...batch }: BatchRecord): AnnotationBatch {
    return { ...batch, annotations: ids.map(id => state.annotations.find(note => note.id === id)!) };
  }

  getBatch(id: string) {
    const state = this.load();
    return this.describe(state, this.record(state, id));
  }

  pendingBatches() {
    const state = this.load();
    const open = new Set(state.annotations.filter(note => note.status === 'queued' || note.status === 'running')
      .map(note => note.batchId));
    return state.batches.filter(batch => open.has(batch.id)).map(batch => this.describe(state, batch));
  }

  begin(id: string) {
    return this.change(state => {
      const batch = this.describe(state, this.record(state, id));
      for (const note of batch.annotations) if (note.status === 'queued') note.status = 'running';
      return batch;
    });
  }

  readSource(batchId: string, file: string) {
    this.getBatch(batchId);
    const { absolute, relative } = this.relativeSource(file);
    if (!editableFile.test(relative) || fs.statSync(absolute).size > maxSourceBytes) {
      throw new Error('Select a supported source file up to 512 KiB.');
    }
    const content = fs.readFileSync(absolute, 'utf8');
    if (Buffer.byteLength(content) > maxSourceBytes) throw new Error('Source file exceeds 512 KiB.');
    return { file: relative, content, expectedDigest: contentDigest(content) };
  }

  report(batchId: string, results: AnnotationResult[], changes: AnnotationFileChange[] = []) {
    if (!Array.isArray(results) || !results.length || results.length > 100
        || new Set(results.map(result => result?.id)).size !== results.length || !Array.isArray(changes) || changes.length > 8) {
      throw new Error('Report distinct results for an existing annotation batch.');
    }
    let bytes = 0;
    const proposed = changes.map(change => {
      if (typeof change?.file !== 'string' || !digestPattern.test(change.expectedDigest)
          || typeof change.content !== 'string') throw new Error('A proposed file needs its original digest and replacement content.');
      const { relative } = this.relativeSource(change.file);
      bytes += Buffer.byteLength(change.content);
      if (!editableFile.test(relative) || bytes > maxSourceBytes) throw new Error('Propose supported source files up to 512 KiB in total.');
      return { file: relative, expectedDigest: change.expectedDigest, content: change.content };
    });
    if (proposed.length && !results.some(result => result?.status === 'done')) {
      throw new Error('Link the proposal to at least one completed annotation.');
    }
    if (new Set(proposed.map(file => file.file)).size !== proposed.length) {
      throw new Error('A source file may appear only once in a proposal.');
    }
    return this.change(state => {
      const record = this.record(state, batchId);
      const batch = this.describe(state, record);
      const hasNewResults = results.some(result => batch.annotations.some(note => note.id === result?.id
        && (note.status === 'queued' || note.status === 'running')));
      const files = new Map((record.changes ?? []).map(file => [file.file, file]));
      for (const change of proposed) {
        const prior = files.get(change.file);
        if ((!prior && !hasNewResults) || (prior && (prior.expectedDigest !== change.expectedDigest || prior.content !== change.content))) {
          throw new Error('A different proposal already exists. Return one coordinated change per file.');
        }
        files.set(change.file, change);
      }
      if (files.size > 8 || [...files.values()].reduce((size, file) => size + Buffer.byteLength(file.content), 0) > maxSourceBytes) {
        throw new Error('The combined proposal is too large.');
      }
      for (const result of results) {
        const note = batch.annotations.find(item => item.id === result?.id);
        if (!note || (result.status !== 'done' && result.status !== 'needs_review')) {
          throw new Error('Report a valid result for an annotation in this batch.');
        }
        const message = this.text(result.message, 4000);
        if ((note.status === result.status || (note.status === 'applied' && result.status === 'done')) && note.message === message) continue;
        if (note.status !== 'queued' && note.status !== 'running') throw new Error('This annotation already has a result.');
        Object.assign(note, { status: result.status, message, hasProposal: result.status === 'done' && proposed.length > 0 });
      }
      record.changes = [...files.values()];
      return this.describe(state, record);
    });
  }

  private proposal(id: string) {
    const batch = this.getBatch(id);
    if (batch.annotations.some(note => note.status === 'queued' || note.status === 'running')) {
      throw new Error('Wait for results for all annotations before reviewing their combined changes.');
    }
    if (!batch.changes?.length) throw new Error('This batch has no proposed source changes.');
    return batch.changes;
  }

  async review(id: string) {
    const result = await this.mutations.previewReplacements(this.proposal(id));
    if (!result.success) throw new Error(result.error);
    return result.files;
  }

  async apply(id: string) {
    if (this.applying.has(id)) throw new Error('This proposal is already being applied.');
    if (this.getBatch(id).annotations.some(note => note.status === 'applied')) return;
    const proposal = this.proposal(id);
    this.applying.add(id);
    try {
      const alreadyApproved = this.change(state => {
        const batch = this.record(state, id);
        const approved = batch.approved;
        batch.approved = true;
        return approved;
      });
      const alreadyWritten = alreadyApproved && proposal.every(file =>
        this.readSource(id, file.file).expectedDigest === contentDigest(file.content));
      if (!alreadyWritten) {
        const result = await this.mutations.applyReplacements('annotation:' + id, proposal);
        if (!result.success) throw new Error(result.error);
      }
      this.change(state => {
        for (const note of state.annotations) {
          if (note.batchId === id && note.hasProposal && note.status === 'done') note.status = 'applied';
        }
      });
    } finally {
      this.applying.delete(id);
    }
  }
}
