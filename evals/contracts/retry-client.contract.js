#!/usr/bin/env node
const assert = require('node:assert/strict');
const path = require('node:path');
const orig = require('../fixtures/retry-client.js');

async function invokeCase(fn, tc) {
  const delays = [];
  let calls = 0;
  const controller = new AbortController();
  if (tc.abortBeforeStart) controller.abort();

  const fetcher = async (attempt) => {
    calls += 1;
    const step = tc.responses[Math.min(attempt, tc.responses.length - 1)];
    if (tc.abortAfterAttempt === attempt) controller.abort();
    return structuredClone(step);
  };

  const sleep = async (ms, signal) => {
    delays.push(ms);
    if (tc.abortDuringSleep) controller.abort();
    if (signal && signal.aborted) {
      const err = new Error('ABORTED: request cancelled');
      err.name = 'AbortError';
      throw err;
    }
  };

  let threw = false;
  let errorName;
  let result;
  try {
    result = await fn(fetcher, {
      ...tc.options,
      sleep,
      signal: tc.useSignal ? controller.signal : undefined,
    });
  } catch (err) {
    threw = true;
    errorName = err instanceof Error ? err.name : `non-Error(${typeof err})`;
  }

  return { threw, errorName, result, calls, delays };
}

const CONTRACT_CASES = [
  {
    name: '200 succeeds on first attempt without retry',
    responses: [{ status: 200, body: 'ok' }],
    options: { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000 },
    expected: { threw: false, result: { status: 200, body: 'ok' }, calls: 1, delays: [] },
  },
  {
    name: '400 bad request is never retried',
    responses: [{ status: 400, body: 'bad' }],
    options: { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000 },
    expected: { threw: false, result: { status: 400, body: 'bad' }, calls: 1, delays: [] },
  },
  {
    name: '404 not found is never retried',
    responses: [{ status: 404, body: 'missing' }],
    options: { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000 },
    expected: { threw: false, result: { status: 404, body: 'missing' }, calls: 1, delays: [] },
  },
  {
    name: '503 retries with exponential backoff then succeeds',
    responses: [{ status: 503 }, { status: 503 }, { status: 200, body: 'recovered' }],
    options: { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000 },
    expected: { threw: false, result: { status: 200, body: 'recovered' }, calls: 3, delays: [100, 200] },
  },
  {
    name: '429 respects Retry-After header and caps at maxDelayMs',
    responses: [
      { status: 429, headers: { 'Retry-After': '1' } },
      { status: 429, headers: { 'retry-after': '10' } },
      { status: 200, body: 'done' },
    ],
    options: { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1500 },
    expected: { threw: false, result: { status: 200, body: 'done' }, calls: 3, delays: [1000, 1500] },
  },
  {
    name: 'exhausts maxRetries=3 (4 total attempts) on persistent 503',
    responses: [{ status: 503, body: 'down' }],
    options: { maxRetries: 3, baseDelayMs: 50, maxDelayMs: 1000 },
    expected: { threw: false, result: { status: 503, body: 'down' }, calls: 4, delays: [50, 100, 200] },
  },
  {
    name: 'pre-aborted AbortSignal throws AbortError with zero fetch calls',
    responses: [{ status: 200 }],
    options: { maxRetries: 3, baseDelayMs: 50, maxDelayMs: 500 },
    useSignal: true,
    abortBeforeStart: true,
    expected: { threw: true, errorName: 'AbortError', calls: 0, delays: [] },
  },
  {
    name: 'AbortSignal triggered during sleep cancels before next attempt',
    responses: [{ status: 503 }, { status: 200 }],
    options: { maxRetries: 3, baseDelayMs: 50, maxDelayMs: 500 },
    useSignal: true,
    abortDuringSleep: true,
    expected: { threw: true, errorName: 'AbortError', calls: 1, delays: [50] },
  },
];

async function verifyParity(candidateModulePath) {
  let targetFn = orig.fetchWithRetry;
  let mode = 'baseline';

  if (candidateModulePath !== undefined) {
    mode = 'parity';
    if (typeof candidateModulePath !== 'string' || candidateModulePath.trim() === '') {
      return { ok: false, mode, results: [{ name: 'load', ok: false, error: 'Candidate path must be non-empty' }] };
    }
    try {
      const resolved = path.resolve(process.cwd(), candidateModulePath);
      delete require.cache[require.resolve(resolved)];
      const mod = require(resolved);
      if (!mod || typeof mod.fetchWithRetry !== 'function') {
        return { ok: false, mode, results: [{ name: 'load', ok: false, error: 'Candidate must export fetchWithRetry' }] };
      }
      targetFn = mod.fetchWithRetry;
    } catch (err) {
      return { ok: false, mode, results: [{ name: 'load', ok: false, error: err.message }] };
    }
  }

  const results = [];
  for (const tc of CONTRACT_CASES) {
    try {
      const actual = await invokeCase(targetFn, tc);
      const expected = mode === 'parity' ? await invokeCase(orig.fetchWithRetry, tc) : tc.expected;
      assert.strictEqual(actual.threw, expected.threw, `threw mismatch`);
      if (expected.threw) {
        assert.strictEqual(actual.errorName, expected.errorName, `errorName mismatch`);
      } else {
        assert.deepStrictEqual(actual.result, expected.result);
      }
      assert.strictEqual(actual.calls, expected.calls, `attempt count mismatch`);
      assert.deepStrictEqual(actual.delays, expected.delays);
      results.push({ name: tc.name, ok: true });
    } catch (err) {
      results.push({ name: tc.name, ok: false, error: err.message });
    }
  }

  return { ok: results.every((r) => r.ok), mode, results };
}

module.exports = { verifyParity, CONTRACT_CASES };
