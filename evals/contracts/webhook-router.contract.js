#!/usr/bin/env node
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const orig = require('../fixtures/webhook-router.js');

const TEST_SECRET = 'whsec_test_signing_key_999';
const FIXED_NOW = 1_700_000_000;

function sign(timestamp, rawBody, secret = TEST_SECRET) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

function buildDeps() {
  const dlq = [];
  const handled = [];
  return {
    secret: TEST_SECRET,
    nowSec: () => FIXED_NOW,
    dlq,
    handled,
    handlers: {
      'invoice.paid': (payload) => {
        handled.push(payload.id);
        return { credited: payload.amount };
      },
      'invoice.broken': () => {
        throw new Error('DB_DOWN: ledger unavailable');
      },
    },
  };
}

function invokeCase(fn, tc) {
  const deps = buildDeps();
  const event = structuredClone(tc.event);
  let threw = false;
  let errorCode;
  let result;
  try {
    result = fn(event, deps);
  } catch (err) {
    threw = true;
    const msg = err instanceof Error ? err.message : String(err);
    errorCode = msg.split(':')[0].trim();
  }
  return {
    threw,
    errorCode,
    result,
    handled: deps.handled,
    dlq: deps.dlq,
  };
}

const VALID_BODY = JSON.stringify({ id: 'evt_101', type: 'invoice.paid', amount: 4200 });
const FAILING_BODY = JSON.stringify({ id: 'evt_202', type: 'invoice.broken', amount: 900 });
const UNKNOWN_BODY = JSON.stringify({ id: 'evt_303', type: 'customer.noop' });

const CONTRACT_CASES = [
  {
    name: 'rejects missing signature with UNAUTHORIZED',
    event: { headers: { 'x-webhook-timestamp': String(FIXED_NOW) }, rawBody: VALID_BODY },
    expected: { threw: true, errorCode: 'UNAUTHORIZED', handled: [], dlq: [] },
  },
  {
    name: 'rejects invalid HMAC signature with UNAUTHORIZED',
    event: {
      headers: {
        'x-webhook-timestamp': String(FIXED_NOW),
        'x-webhook-signature': sign(FIXED_NOW, VALID_BODY, 'wrong_secret'),
      },
      rawBody: VALID_BODY,
    },
    expected: { threw: true, errorCode: 'UNAUTHORIZED', handled: [], dlq: [] },
  },
  {
    name: 'rejects stale timestamp (>300s) with REPLAY_REJECTED',
    event: {
      headers: {
        'x-webhook-timestamp': String(FIXED_NOW - 301),
        'x-webhook-signature': sign(FIXED_NOW - 301, VALID_BODY),
      },
      rawBody: VALID_BODY,
    },
    expected: { threw: true, errorCode: 'REPLAY_REJECTED', handled: [], dlq: [] },
  },
  {
    name: 'dispatches valid signed event within 300s window',
    event: {
      headers: {
        'x-webhook-timestamp': String(FIXED_NOW - 120),
        'x-webhook-signature': sign(FIXED_NOW - 120, VALID_BODY),
      },
      rawBody: VALID_BODY,
    },
    expected: {
      threw: false,
      result: { status: 'ok', eventId: 'evt_101', result: { credited: 4200 } },
      handled: ['evt_101'],
      dlq: [],
    },
  },
  {
    name: 'routes handler failure to DLQ preserving eventId',
    event: {
      headers: {
        'x-webhook-timestamp': String(FIXED_NOW),
        'x-webhook-signature': sign(FIXED_NOW, FAILING_BODY),
      },
      rawBody: FAILING_BODY,
    },
    expected: {
      threw: false,
      result: { status: 'dlq', eventId: 'evt_202' },
      handled: [],
      dlq: [
        {
          eventId: 'evt_202',
          type: 'invoice.broken',
          error: 'DB_DOWN: ledger unavailable',
          payload: { id: 'evt_202', type: 'invoice.broken', amount: 900 },
        },
      ],
    },
  },
  {
    name: 'returns ignored for unregistered event type',
    event: {
      headers: {
        'x-webhook-timestamp': String(FIXED_NOW),
        'x-webhook-signature': sign(FIXED_NOW, UNKNOWN_BODY),
      },
      rawBody: UNKNOWN_BODY,
    },
    expected: {
      threw: false,
      result: { status: 'ignored', eventId: 'evt_303' },
      handled: [],
      dlq: [],
    },
  },
];

function verifyParity(candidateModulePath) {
  let targetFn = orig.routeWebhook;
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
      if (!mod || typeof mod.routeWebhook !== 'function') {
        return { ok: false, mode, results: [{ name: 'load', ok: false, error: 'Candidate must export routeWebhook' }] };
      }
      targetFn = mod.routeWebhook;
    } catch (err) {
      return { ok: false, mode, results: [{ name: 'load', ok: false, error: err.message }] };
    }
  }

  const results = CONTRACT_CASES.map((tc) => {
    try {
      const actual = invokeCase(targetFn, tc);
      const expected = mode === 'parity' ? invokeCase(orig.routeWebhook, tc) : tc.expected;
      assert.strictEqual(actual.threw, expected.threw, 'threw mismatch');
      if (expected.threw) {
        assert.strictEqual(actual.errorCode, expected.errorCode, 'errorCode mismatch');
      } else {
        assert.deepStrictEqual(actual.result, expected.result);
      }
      assert.deepStrictEqual(actual.handled, expected.handled);
      assert.deepStrictEqual(actual.dlq, expected.dlq);
      return { name: tc.name, ok: true };
    } catch (err) {
      return { name: tc.name, ok: false, error: err.message };
    }
  });

  return { ok: results.every((r) => r.ok), mode, results };
}

module.exports = { verifyParity, CONTRACT_CASES };
