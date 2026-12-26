import assert from 'node:assert/strict';
import { databaseErrorCode, isTransientDatabaseError, retryTransientDatabase } from '../server/db.js';

let attempts = 0;
const waits = [];
const recovered = await retryTransientDatabase(async () => {
  attempts += 1;
  if (attempts < 3) throw Object.assign(new Error('synthetic transient failure'), { code: 'EAI_AGAIN' });
  return 'recovered';
}, { attempts: 4, baseDelayMs: 10, maxDelayMs: 30, random: () => 0, sleep: async (ms) => waits.push(ms) });
assert.equal(recovered, 'recovered');
assert.equal(attempts, 3);
assert.deepEqual(waits, [8, 15]);

let permanentAttempts = 0;
await assert.rejects(() => retryTransientDatabase(async () => {
  permanentAttempts += 1;
  throw Object.assign(new Error('synthetic permanent failure'), { code: 'P2002' });
}, { attempts: 4, sleep: async () => assert.fail('permanent errors must not be retried') }));
assert.equal(permanentAttempts, 1);
assert.equal(isTransientDatabaseError({ code: 'P1001' }), true);
assert.equal(databaseErrorCode({ code: 'P1001', message: 'must not be logged' }), 'P1001');
console.log('PASS: transient failures use bounded exponential retry with jitter');
console.log('PASS: permanent errors are not retried; error classification is sanitized');
