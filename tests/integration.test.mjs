/** The acceptance walk against a real lets engine (../lets or LETS_REPO). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { letsRepo, python, walkthrough } from '../demo/scenario.mjs';

test('the fifteen acceptance criteria, end to end', { skip: letsRepo() ? false : 'no lets checkout (set LETS_REPO)', timeout: 240_000 }, async () => {
  const { done } = await walkthrough();
  assert.equal(done.length, python() ? 15 : 14);
});
