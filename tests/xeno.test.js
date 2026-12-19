import test from 'node:test';
import assert from 'node:assert';
import { xenoTrace } from '../nexus-addon/tabs/xeno-trace.js';

test('xenoTrace gives the site type the game shows', () => {
  // Answers of the game client's own function (xeno chunk, 2026-12-19) for these ids.
  const game = { 1: 'observatory', 2: 'necropolis', 3: 'ruins', 4: 'ruins', 125441: 'ruins', 999999937: 'observatory' };
  for (const [id, type] of Object.entries(game)) assert.strictEqual(xenoTrace(Number(id)), type, `moon ${id}`);
  assert.strictEqual(xenoTrace('2'), 'necropolis');   // ids may come as strings
});
