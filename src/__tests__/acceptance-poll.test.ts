import { expect, test } from 'vitest';
import { pollPreview } from '../../scripts/acceptance-poll.mjs';

test('preview polling survives navigation and waits for the persisted rendering', async () => {
  let reads = 0;
  const result = await pollPreview(() => {
    if (++reads === 1) throw new Error('Execution context was destroyed, most likely because of a navigation');
    return reads === 2 ? { left: 16, translate: '' } : { left: 56, translate: '' };
  }, position => position.translate === '' && Math.abs(position.left - 56) <= 1, { interval: 0 });
  expect(result).toEqual({ left: 56, translate: '' });
  expect(reads).toBe(3);
  await expect(pollPreview(() => { throw new Error('Unexpected evaluation error'); }, () => true))
    .rejects.toThrow('Unexpected evaluation error');
});
