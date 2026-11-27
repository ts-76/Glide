import type { SourcePreviewFile } from '@srivarsank/core';

type Hunk = SourcePreviewFile['hunks'][number];
type Line = Hunk['lines'][number];
const CONTEXT_LINES = 2;
const MAX_CHANGED_LINES = 256;
const MAX_COMPARISONS = 500_000;
const MAX_PREVIEW_BYTES = 128 * 1024;

function previewLimit(): Error {
  return new Error('PREVIEW_LIMIT: The source diff is too large. Review fewer changes at a time.');
}

// Bounded Myers line diff. Each frontier stores the furthest before-line reached
// on a diagonal using the current number of insertions and deletions.
function changedLines(before: string[], after: string[]): Line[] {
  const offset = MAX_CHANGED_LINES + 1;
  const trace: Int32Array[] = [];
  const frontier = new Int32Array(2 * offset + 1);
  let comparisons = 0;
  for (let distance = 0; distance <= MAX_CHANGED_LINES; distance++) {
    trace.push(frontier.slice());
    for (let k = -distance; k <= distance; k += 2) {
      const index = offset + k;
      const fromInsertion = k === -distance || (k !== distance && frontier[index - 1] < frontier[index + 1]);
      let x = fromInsertion ? frontier[index + 1] : frontier[index - 1] + 1;
      let y = x - k;
      while (x < before.length && y < after.length) {
        if (++comparisons > MAX_COMPARISONS) throw previewLimit();
        if (before[x] !== after[y]) break;
        x++;
        y++;
      }
      frontier[index] = x;
      if (x < before.length || y < after.length) continue;

      const lines: Line[] = [];
      for (let step = distance; step >= 0; step--) {
        const diagonal = x - y;
        const previous = trace[step];
        const insertion = diagonal === -step || (diagonal !== step
          && previous[offset + diagonal - 1] < previous[offset + diagonal + 1]);
        const previousDiagonal = diagonal + (insertion ? 1 : -1);
        const previousX = previous[offset + previousDiagonal];
        const previousY = previousX - previousDiagonal;
        while (x > previousX && y > previousY) {
          lines.push({ kind: 'context', text: before[--x] });
          y--;
        }
        if (step > 0) lines.push(insertion ? { kind: 'add', text: after[--y] } : { kind: 'remove', text: before[--x] });
      }
      return lines.reverse();
    }
  }
  throw previewLimit();
}

export function sourcePreview(buffers: Iterable<{ file: string; before: string; after: string }>): SourcePreviewFile[] {
  const files: SourcePreviewFile[] = [];
  for (const { file, before, after } of buffers) {
    if (before === after) continue;
    const lines = changedLines(before.split('\n'), after.split('\n'));
    const ranges: { start: number; end: number }[] = [];
    lines.forEach((line, index) => {
      if (line.kind === 'context') return;
      const start = Math.max(0, index - CONTEXT_LINES);
      const end = Math.min(lines.length, index + CONTEXT_LINES + 1);
      const last = ranges.at(-1);
      if (last && start <= last.end) last.end = end;
      else ranges.push({ start, end });
    });
    let beforeStart = 1;
    let afterStart = 1;
    let position = 0;
    const hunks = ranges.map(({ start, end }) => {
      for (; position < start; position++) {
        if (lines[position].kind !== 'add') beforeStart++;
        if (lines[position].kind !== 'remove') afterStart++;
      }
      return { beforeStart, afterStart, lines: lines.slice(start, end) };
    });
    files.push({ file, hunks });
  }
  if (Buffer.byteLength(JSON.stringify(files)) > MAX_PREVIEW_BYTES) throw previewLimit();
  return files;
}
