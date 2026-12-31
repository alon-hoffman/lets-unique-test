import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chargeWithRetry, checkout } from '../src/checkout.js';

test('records the transaction after a successful charge', async () => {
  const saved = [];
  const provider = { charge: async () => ({ id: 'ch_1' }) };
  const transactions = { save: async (t) => saved.push(t) };
  const result = await checkout({ provider, transactions }, { id: 'o1', amount: 40 });
  assert.deepEqual(result, { status: 'paid', chargeId: 'ch_1' });
  assert.deepEqual(saved, [{ orderId: 'o1', amount: 40, chargeId: 'ch_1' }]);
});

test('retries a failing charge', async () => {
  let calls = 0;
  const provider = { charge: async () => { calls += 1; if (calls < 2) throw new Error('flaky'); return { id: 'ch_2' }; } };
  const receipt = await chargeWithRetry(provider, 10);
  assert.ok(receipt);
});
