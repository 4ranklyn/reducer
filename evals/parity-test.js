#!/usr/bin/env node
const assert = require('node:assert/strict');
const path = require('node:path');
const orig = require('./fixtures/verbose-module.js');

function safeClone(value) {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function createDb(initialProcessed = []) {
  const processed = new Set(initialProcessed);
  const committedPayloads = [];
  const hasProcessedCalls = [];
  let commitCalls = 0;

  return {
    get commitCalls() {
      return commitCalls;
    },
    hasProcessed(key) {
      hasProcessedCalls.push(safeClone(key));
      return processed.has(key);
    },
    commit(payload) {
      commitCalls += 1;
      committedPayloads.push(safeClone(payload));
      if (payload && payload.id !== undefined) {
        processed.add(payload.id);
      }
      return { status: 200, committed: payload };
    },
    snapshot() {
      return {
        commitCalls,
        hasProcessedCalls: safeClone(hasProcessedCalls),
        processed: Array.from(processed).sort(),
        committedPayloads: safeClone(committedPayloads),
      };
    },
  };
}

function errorCase(name, req, expectedError, expectedHasProcessedCalls = []) {
  return {
    name,
    req,
    initialProcessed: [],
    expectedThrew: true,
    expectedErrorType: 'Error:Error',
    expectedError,
    expectedCommitCalls: 0,
    expectedHasProcessedCalls,
    expectedProcessed: [],
  };
}

const BASELINE_CASES = [
  errorCase('Null request', null, 'UNAUTHORIZED: missing cryptographic signature'),
  errorCase('Missing headers', { url: 'https://api.stripe.com' }, 'UNAUTHORIZED: missing cryptographic signature'),
  errorCase('Missing signature', { headers: {}, url: 'https://api.stripe.com' }, 'UNAUTHORIZED: missing cryptographic signature'),
  errorCase(
    'Missing idempotency key',
    { headers: { 'x-signature': 'sig123' }, url: 'https://api.stripe.com' },
    'BAD_REQUEST: missing idempotency key'
  ),
  errorCase(
    'Missing URL',
    {
      headers: { 'x-signature': 'sig123', 'idempotency-key': 'idem-missing-url' },
      payload: { id: 'txn-missing-url', amount: 100 },
    },
    'SECURITY_VIOLATION: TLS 1.3 required',
    ['idem-missing-url']
  ),
  errorCase(
    'Insecure HTTP URL',
    {
      headers: { 'x-signature': 'sig123', 'idempotency-key': 'idem-http' },
      url: 'http://insecure.com',
      payload: { id: 'txn-http', amount: 100 },
    },
    'SECURITY_VIOLATION: TLS 1.3 required',
    ['idem-http']
  ),
  errorCase(
    'Non-string URL',
    {
      headers: { 'x-signature': 'sig123', 'idempotency-key': 'idem-non-str' },
      url: 12345,
      payload: { id: 'txn-non-str', amount: 100 },
    },
    'SECURITY_VIOLATION: TLS 1.3 required',
    ['idem-non-str']
  ),
  {
    name: 'Valid Payment',
    req: {
      headers: { 'x-signature': 'sig123', 'idempotency-key': 'idem-valid' },
      url: 'https://api.stripe.com',
      payload: { id: 'txn-valid', amount: 100 },
    },
    initialProcessed: [],
    expectedThrew: false,
    expectedResult: { status: 200, committed: { id: 'txn-valid', amount: 100 } },
    expectedCommitCalls: 1,
    expectedHasProcessedCalls: ['idem-valid'],
    expectedProcessed: ['txn-valid'],
  },
  {
    name: 'Duplicate Key (Idempotent)',
    req: {
      headers: { 'x-signature': 'sig123', 'idempotency-key': 'idem-dup' },
      url: 'https://api.stripe.com',
      payload: { id: 'txn-dup', amount: 100 },
    },
    initialProcessed: ['idem-dup'],
    expectedThrew: false,
    expectedResult: { status: 200, message: 'Duplicate transaction safely ignored' },
    expectedCommitCalls: 0,
    expectedHasProcessedCalls: ['idem-dup'],
    expectedProcessed: ['idem-dup'],
  },
];

function invokeTransaction(fn, req, db) {
  const reqCopy = structuredClone(req);
  let threw = false;
  let errorType;
  let errorMessage;
  let result;

  try {
    result = fn(reqCopy, db);
  } catch (err) {
    threw = true;
    if (err instanceof Error) {
      const ctorName = err.constructor ? err.constructor.name : 'Unknown';
      errorType = `${ctorName}:${err.name}`;
      errorMessage = err.message;
    } else {
      errorType = `non-Error(${typeof err})`;
      errorMessage = String(err);
    }
  }

  return { threw, errorType, errorMessage, result, finalReq: reqCopy };
}

function assertOwnDescriptorsEqual(actual, expected, seen = new WeakSet()) {
  if (actual === null || expected === null || typeof actual !== 'object' || typeof expected !== 'object') {
    return;
  }
  if (seen.has(actual)) return;
  seen.add(actual);

  const actualKeys = Reflect.ownKeys(actual);
  const expectedKeys = Reflect.ownKeys(expected);
  assert.deepStrictEqual(actualKeys, expectedKeys, 'own property keys differ');

  for (const key of actualKeys) {
    const d1 = Object.getOwnPropertyDescriptor(actual, key);
    const d2 = Object.getOwnPropertyDescriptor(expected, key);
    assert.strictEqual(d1.enumerable, d2.enumerable, `enumerable flag differs for ${String(key)}`);
    assert.strictEqual(d1.writable, d2.writable, `writable flag differs for ${String(key)}`);
    assert.strictEqual(d1.configurable, d2.configurable, `configurable flag differs for ${String(key)}`);
    assert.strictEqual(Boolean(d1.get), Boolean(d2.get), `getter differs for ${String(key)}`);
    assert.strictEqual(Boolean(d1.set), Boolean(d2.set), `setter differs for ${String(key)}`);
    if ('value' in d1 && 'value' in d2) {
      assertOwnDescriptorsEqual(d1.value, d2.value, seen);
    }
  }
}

function assertReqUnchanged(actualReq, expectedReq, label) {
  try {
    assert.deepStrictEqual(actualReq, expectedReq);
    assertOwnDescriptorsEqual(actualReq, expectedReq);
  } catch (err) {
    throw new Error(`${label}: ${err.message}`);
  }
}

function runBaselineChecks() {
  const results = BASELINE_CASES.map((tc) => {
    const db = createDb(tc.initialProcessed);
    const outcome = invokeTransaction(orig.processPaymentTransaction, tc.req, db);
    const snap = db.snapshot();

    try {
      assert.strictEqual(outcome.threw, tc.expectedThrew, `expected threw=${tc.expectedThrew}, got threw=${outcome.threw}`);
      if (tc.expectedThrew) {
        assert.strictEqual(outcome.errorType, tc.expectedErrorType);
        assert.strictEqual(outcome.errorMessage, tc.expectedError);
      } else {
        assert.deepStrictEqual(outcome.result, tc.expectedResult);
      }
      assertReqUnchanged(outcome.finalReq, tc.req, 'baseline mutated req');
      assert.strictEqual(db.commitCalls, tc.expectedCommitCalls);
      assert.deepStrictEqual(snap.hasProcessedCalls, tc.expectedHasProcessedCalls);
      assert.deepStrictEqual(snap.processed, tc.expectedProcessed.slice().sort());
      return { name: tc.name, ok: true };
    } catch (err) {
      return { name: tc.name, ok: false, error: err.message };
    }
  });

  return { ok: results.every((r) => r.ok), mode: 'baseline', results };
}

function failLoad(error) {
  return { ok: false, mode: 'parity', results: [{ name: 'load', ok: false, error }] };
}

function verifyParity(candidateModulePath) {
  if (candidateModulePath === undefined) {
    return runBaselineChecks();
  }
  if (typeof candidateModulePath !== 'string' || candidateModulePath.trim().length === 0) {
    return failLoad('Candidate module path must be a non-empty string');
  }

  let candidate;
  try {
    const resolvedPath = path.resolve(process.cwd(), candidateModulePath);
    const cacheKey = require.resolve(resolvedPath);
    delete require.cache[cacheKey];
    candidate = require(resolvedPath);
  } catch (err) {
    return failLoad(err.message);
  }

  if (!candidate || typeof candidate.processPaymentTransaction !== 'function') {
    return failLoad('Candidate module must export a processPaymentTransaction function');
  }

  const results = BASELINE_CASES.map((tc) => {
    const db1 = createDb(tc.initialProcessed);
    const db2 = createDb(tc.initialProcessed);
    const out1 = invokeTransaction(orig.processPaymentTransaction, tc.req, db1);
    const out2 = invokeTransaction(candidate.processPaymentTransaction, tc.req, db2);

    try {
      assert.strictEqual(out2.threw, out1.threw, `throw mismatch: expected threw=${out1.threw}, got threw=${out2.threw}`);
      assert.strictEqual(out2.errorType, out1.errorType, `error type mismatch: expected ${out1.errorType}, got ${out2.errorType}`);
      assert.strictEqual(out2.errorMessage, out1.errorMessage, `error mismatch: expected ${out1.errorMessage}, got ${out2.errorMessage}`);
      assert.deepStrictEqual(out2.result, out1.result);
      assertReqUnchanged(out2.finalReq, out1.finalReq, 'request mutation mismatch');
      assert.strictEqual(db2.commitCalls, db1.commitCalls, `db.commit call count mismatch: expected ${db1.commitCalls}, got ${db2.commitCalls}`);
      assert.deepStrictEqual(db2.snapshot(), db1.snapshot());
      return { name: tc.name, ok: true };
    } catch (err) {
      return { name: tc.name, ok: false, error: err.message };
    }
  });

  return { ok: results.every((r) => r.ok), mode: 'parity', results };
}

function runCli(argv = process.argv.slice(2)) {
  if (argv.length > 1) {
    console.error(`[FAIL] args: Expected at most 1 argument ([candidate-module.js]), got ${argv.length}`);
    console.log('\nFINAL RESULT: FAIL');
    process.exit(1);
  }

  const candidatePath = argv.length === 1 ? argv[0] : undefined;
  const result = verifyParity(candidatePath);

  console.log(
    result.mode === 'baseline'
      ? '=== PARITY BASELINE CHECK: evals/fixtures/verbose-module.js ===\n'
      : `=== PARITY CHECK: evals/fixtures/verbose-module.js vs ${candidatePath} ===\n`
  );

  for (const entry of result.results) {
    if (entry.ok) {
      console.log(`[PASS] ${entry.name}`);
    } else {
      console.error(`[FAIL] ${entry.name}: ${entry.error}`);
    }
  }

  console.log(`\nFINAL RESULT: ${result.ok ? 'PASS' : 'FAIL'}`);
  if (!result.ok) process.exit(1);
  return result;
}

if (require.main === module) {
  runCli();
}

module.exports = { verifyParity, BASELINE_CASES, runCli };
