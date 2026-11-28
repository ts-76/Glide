import { describe, expect, it } from 'vitest';
import { alignmentCell, alignmentStyles } from '../../packages/overlay/src/react-editor/inspector-layout.js';
import { proportionalSize, sizeRatio } from '../../packages/overlay/src/react-editor/sizing.js';

describe('inspector alignment', () => {
  it.each([
    ['row', 'end', 'start'],
    ['column', 'start', 'end'],
  ])('maps the top-right cell for %s', (direction, justifyContent, alignItems) => {
    expect(alignmentStyles(direction, 2, 0, 'normal')).toEqual({ justifyContent, alignItems });
    expect(alignmentCell(direction, 'nowrap', justifyContent, alignItems)).toEqual({ x: 2, y: 0 });
  });

  it.each(['space-between', 'space-around', 'space-evenly'])('preserves %s on the main axis', justify => {
    expect(alignmentStyles('row', 0, 2, justify)).toEqual({ justifyContent: justify, alignItems: 'end' });
    expect(alignmentStyles('column', 1, 0, justify)).toEqual({ justifyContent: justify, alignItems: 'center' });
    expect(alignmentCell('row', 'nowrap', justify, 'end')).toEqual({ x: 0, y: 2 });
    expect(alignmentCell('column', 'nowrap', justify, 'center')).toEqual({ x: 1, y: 0 });
  });

  it('recognizes flex-relative positions on reversed axes', () => {
    expect(alignmentCell('row-reverse', 'wrap-reverse', 'flex-start', 'flex-end')).toEqual({ x: 2, y: 0 });
    expect(alignmentCell('column-reverse', 'nowrap', 'start', 'end')).toEqual({ x: 2, y: 0 });
  });

  it('does not highlight a cell for stretch or baseline alignment', () => {
    for (const align of ['normal', 'stretch', 'baseline']) {
      expect(alignmentCell('row', 'nowrap', 'center', align)).toEqual({ x: 1, y: -1 });
    }
  });
});

describe('inspector proportions', () => {
  it('derives the ratio from the rendered rectangle', () => {
    expect(sizeRatio({ width: 125.25, height: 50.1 })).toBeCloseTo(2.5);
    expect(sizeRatio(null)).toBeNull();
    expect(sizeRatio({ width: 100, height: 0 })).toBeNull();
    expect(sizeRatio({ width: Infinity, height: 40 })).toBeNull();
  });

  it('returns both declarations from either axis and preserves fractional pixels', () => {
    expect(proportionalSize('width', '100px', 3)).toEqual({ width: '100px', height: '33.333333px' });
    expect(proportionalSize('height', '12.5px', 2.5)).toEqual({ width: '31.25px', height: '12.5px' });
    expect(proportionalSize('width', '0px', 2)).toEqual({ width: '0px', height: '0px' });
    expect(proportionalSize('width', '40PX', 2)).toEqual({ width: '40px', height: '20px' });
  });

  it.each(['40%', 'auto', '-5px', 'calc(12px + 1%)'])('rejects %s while locked', value => {
    expect(() => proportionalSize('width', value, 2)).toThrow('non-negative pixel value');
  });
});
