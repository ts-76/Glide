import type { PreviewSizing } from '@srivarsank/core';

export type SizeAxis = 'width' | 'height';
export type SizeMode = 'fixed' | 'hug' | 'fill';

export function sizeRatio(rect: { width: number; height: number } | null): number | null {
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const ratio = rect.width / rect.height;
  return Number.isFinite(ratio) && ratio > 0 ? ratio : null;
}

export function proportionalSize(axis: SizeAxis, value: string, ratio: number): Record<SizeAxis, string> {
  const pixels = /^(\d+\.?\d*|\.\d+)px$/i.exec(value);
  if (!pixels) throw new Error('Enter a non-negative pixel value to constrain proportions.');
  const amount = Number(pixels[1]);
  const companion = axis === 'width' ? amount / ratio : amount * ratio;
  if (!Number.isFinite(companion) || companion < 0) throw new Error('The proportional size is out of range.');
  const proportional = Number(companion.toFixed(6)) + 'px';
  const edited = pixels[1] + 'px';
  return axis === 'width' ? { width: edited, height: proportional } : { width: proportional, height: edited };
}

export function sizeMode(sizing: PreviewSizing, axis: SizeAxis): SizeMode | 'source' {
  const size = sizing[axis];
  if (sizing.mainAxis === axis && size === 'auto' && Number(sizing.flexGrow) > 0
      && ['0px', '0%'].includes(sizing.flexBasis)) return 'fill';
  if (size === 'stretch' || size === '100%') return 'fill';
  if (size === 'fit-content' || size === 'max-content') return 'hug';
  return size.endsWith('px') ? 'fixed' : 'source';
}

export function sizeStyles(
  sizing: PreviewSizing, axis: SizeAxis, mode: SizeMode, fixed: string, display?: string,
): Record<string, string> {
  const main = sizing.mainAxis === axis;
  const overrides: Record<string, string> = {};
  if (display === 'inline') overrides.display = 'inline-block';
  if (main && mode === 'fill') {
    return { ...overrides, [axis]: 'auto', flexGrow: '1', flexShrink: '1', flexBasis: '0px' };
  }
  if (main) {
    Object.assign(overrides, { flexGrow: '0', flexBasis: 'auto', flexShrink: '0' });
  }
  const fill = CSS.supports(axis, 'stretch') ? 'stretch' : '100%';
  return { ...overrides, [axis]: mode === 'hug' ? 'fit-content' : mode === 'fill' ? fill : fixed };
}
