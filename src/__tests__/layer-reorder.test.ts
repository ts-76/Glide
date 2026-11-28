import { expect, test } from 'vitest';
import { findLayerDrop, layerMoveTargets } from '../../packages/overlay/src/react-editor/layer-reorder.js';
import type { Layer } from '../../packages/overlay/src/react-editor/editor-model.js';

function layer(instanceId: string, name: string, line: number, children: Layer[] = [], file = 'App.tsx'): Layer {
  return { id: `${file}:${line}:1`, instanceId, name, children };
}

const move = layer('move', 'div', 3, [layer('grandchild', 'div', 4)]);
const origin = layer('origin', 'section', 2, [move]);
const anchor = layer('anchor', 'p', 6);
const destination = layer('destination', 'aside', 5, [anchor]);
const empty = layer('empty', 'aside', 7);
const targets = layerMoveTargets([layer('main', 'main', 1, [origin, destination, empty])]);

test('moves an only child inside an empty container and around another parent’s children', () => {
  expect(targets.get('move')?.peers).toEqual(['move']);
  expect(findLayerDrop(targets, 'move', 'empty', 0.5)).toEqual({ id: 'empty', position: 'inside' });
  expect(findLayerDrop(targets, 'move', 'anchor', 0.1)).toEqual({ id: 'anchor', position: 'before' });
  expect(findLayerDrop(targets, 'move', 'anchor', 0.9)).toEqual({ id: 'anchor', position: 'after' });
});

test('keeps sibling order controls and prevents moving a layer into or beside its descendants', () => {
  expect(targets.get('origin')?.peers).toEqual(['origin', 'destination', 'empty']);
  expect(findLayerDrop(targets, 'origin', 'destination', 0.9)).toEqual({ id: 'destination', position: 'after' });
  expect(findLayerDrop(targets, 'move', 'move', 0.5)).toBeNull();
  expect(findLayerDrop(targets, 'move', 'grandchild', 0.5)).toBeNull();
  expect(findLayerDrop(targets, 'origin', 'grandchild', 0.9)).toBeNull();
});

test('excludes repeated source instances, cross-file destinations, and incompatible container tags', () => {
  const listItem = layer('item', 'li', 12);
  const list = layer('list', 'ol', 11, [listItem]);
  const repeated = layer('repeated', 'aside', 7);
  const otherFile = layer('other', 'aside', 8, [], 'Other.tsx');
  const root = layer('main', 'main', 1, [origin, destination, empty, repeated, otherFile, list]);
  const eligible = layerMoveTargets([root]);
  expect(eligible.has('empty')).toBe(false);
  expect(eligible.has('repeated')).toBe(false);
  expect(findLayerDrop(eligible, 'move', 'other', 0.5)).toBeNull();
  expect(findLayerDrop(eligible, 'item', 'destination', 0.5)).toBeNull();
  expect(findLayerDrop(eligible, 'item', 'list', 0.5)).toEqual({ id: 'list', position: 'inside' });
});
