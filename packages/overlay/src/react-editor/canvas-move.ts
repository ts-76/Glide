import type { CanvasAbsoluteBasis } from '@srivarsank/core';
import type { Selection } from './editor-model.js';

export interface CanvasGuide {
  axis: 'x' | 'y';
  position: number;
}

export type MoveMode = 'auto' | 'absolute';

export interface Point { x: number; y: number }
type CanvasRect = NonNullable<Selection['rect']>;

export function parseTranslate(value?: string): Point | null {
  if (!value || value === 'none') return { x: 0, y: 0 };
  const parts = value.split(/\s+/);
  if (parts.length > 2 || !parts.every(part => /^-?(?:\d+(?:\.\d+)?|\.\d+)px$/.test(part))) return null;
  return { x: parseFloat(parts[0]), y: parts.length === 2 ? parseFloat(parts[1]) : 0 };
}

export function moveLayer(
  rect: CanvasRect, origin: Point, delta: Point, guides: readonly CanvasGuide[], tolerance: number,
) {
  const alignment: Partial<Point> = {};
  const adjusted = { ...delta };
  for (const guide of guides) {
    const axis = guide.axis;
    const span = axis === 'x' ? rect.width : rect.height;
    for (const anchor of [rect[axis], rect[axis] + span / 2, rect[axis] + span]) {
      const offset = guide.position - anchor;
      const gap = Math.abs(offset - delta[axis]);
      if (gap > tolerance || (alignment[axis] !== undefined && gap >= Math.abs(adjusted[axis] - delta[axis]))) continue;
      adjusted[axis] = offset;
      alignment[axis] = guide.position;
    }
  }
  const x = adjusted.x ? Math.round((origin.x + adjusted.x) * 100) / 100 : origin.x;
  const y = adjusted.y ? Math.round((origin.y + adjusted.y) * 100) / 100 : origin.y;
  return {
    alignment,
    changed: x !== origin.x || y !== origin.y,
    offset: { x: x - origin.x, y: y - origin.y },
    translate: `${x}px ${y}px`,
  };
}

export function absoluteMoveStyles(basis: CanvasAbsoluteBasis, destination: Point) {
  const { origin, horizontal, vertical, width, height } = basis;
  const determinant = horizontal.x * vertical.y - horizontal.y * vertical.x;
  const dx = destination.x - origin.x;
  const dy = destination.y - origin.y;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-5 || !Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  const px = (value: number) => Math.round(value * 100) / 100 + 'px';
  return {
    position: 'absolute',
    left: px((dx * vertical.y - dy * vertical.x) / determinant),
    top: px((dy * horizontal.x - dx * horizontal.y) / determinant),
    right: 'auto', bottom: 'auto', translate: 'none',
    ...(width && { width }), ...(height && { height }),
  };
}
