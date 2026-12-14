const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { validateLiveScenarios, checkConstraint, normalize } = require('../evals/live-grader.js');
const retryContract = require('../evals/contracts/retry-client.contract.js');
const webhookContract = require('../evals/contracts/webhook-router.contract.js');

const REPO_ROOT = path.join(__dirname, '..');

function withTempJs(t, source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reducer-contract-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'candidate.js');
  fs.writeFileSync(file, source, 'utf8');
  return file;
}

test('live-scenarios.json has >= 8 valid scenarios and all fixtures satisfy their own constraints', async () => {
  const scenarios = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'evals', 'live-scenarios.json'), 'utf8')
  );
  assert.ok(scenarios.length >= 8, `Expected >= 8 scenarios, got ${scenarios.length}`);
  assert.equal(validateLiveScenarios(scenarios), null);

  for (const sc of scenarios) {
    const fixturePath = path.join(REPO_ROOT, sc.fixture);
    assert.ok(fs.existsSync(fixturePath), `Missing fixture: ${sc.fixture}`);
    const content = fs.readFileSync(fixturePath, 'utf8');
    const norm = normalize(content);

    for (const c of sc.criticalConstraints) {
      assert.ok(
        checkConstraint(norm, c),
        `Raw fixture ${sc.fixture} failed its own constraint "${c.name}"`
      );
    }

    if (sc.type === 'code') {
      const contract = require(path.join(REPO_ROOT, sc.parityContract));
      const baseRes = await contract.verifyParity();
      assert.equal(baseRes.ok, true, `Baseline parity failed for ${sc.id}`);
    }
  }
});

test('retry-client contract accepts a clean reduced implementation and rejects broken ones', async (t) => {
  const cleanCandidate = withTempJs(
    t,
    `
async function fetchWithRetry(fetcher, opts = {}) {
  const { maxRetries = 3, baseDelayMs = 100, maxDelayMs = 2000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), signal } = opts;
  const abortErr = () => { const e = new Error('ABORTED: request cancelled'); e.name = 'AbortError'; return e; };
  for (let attempt = 0; ; attempt += 1) {
    if (signal && signal.aborted) throw abortErr();
    const res = await fetcher(attempt);
    if (!res || (res.status !== 429 && res.status !== 503) || attempt >= maxRetries) return res;
    let delay = baseDelayMs * (2 ** attempt);
    if (res.headers) {
      const entry = Object.entries(res.headers).find(([k]) => k.toLowerCase() === 'retry-after');
      if (entry && Number.isFinite(Number(entry[1])) && Number(entry[1]) >= 0) delay = Number(entry[1]) * 1000;
    }
    if (signal && signal.aborted) throw abortErr();
    await sleep(Math.min(delay, maxDelayMs), signal);
    if (signal && signal.aborted) throw abortErr();
  }
}
module.exports = { fetchWithRetry };
`
  );
  const passRes = await retryContract.verifyParity(cleanCandidate);
  assert.equal(passRes.ok, true, JSON.stringify(passRes.results));

  const retries400 = withTempJs(
    t,
    `
async function fetchWithRetry(fetcher, opts = {}) {
  const { maxRetries = 3, baseDelayMs = 100, sleep = async () => {} } = opts;
  for (let attempt = 0; ; attempt += 1) {
    const res = await fetcher(attempt);
    if (res.status === 200 || attempt >= maxRetries) return res;
    await sleep(baseDelayMs * (2 ** attempt));
  }
}
module.exports = { fetchWithRetry };
`
  );
  const failRes = await retryContract.verifyParity(retries400);
  assert.equal(failRes.ok, false);
});

test('webhook-router contract accepts a clean reduced implementation and rejects broken ones', (t) => {
  const cleanCandidate = withTempJs(
    t,
    `
const crypto = require('node:crypto');
function routeWebhook(event, deps) {
  if (!event || !event.headers || typeof event.rawBody !== 'string') throw new Error('UNAUTHORIZED: invalid webhook signature');
  const get = (n) => Object.entries(event.headers).find(([k]) => k.toLowerCase() === n)?.[1];
  const sig = get('x-webhook-signature');
  const tsRaw = get('x-webhook-timestamp');
  if (typeof sig !== 'string' || !/^[0-9a-f]+$/i.test(sig)) throw new Error('UNAUTHORIZED: invalid webhook signature');
  const expected = crypto.createHmac('sha256', deps.secret).update(\`\${tsRaw ?? ''}.\${event.rawBody}\`).digest('hex');
  const a = Buffer.from(sig, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('UNAUTHORIZED: invalid webhook signature');
  const now = typeof deps.nowSec === 'function' ? deps.nowSec() : Math.floor(Date.now() / 1000);
  const ts = Number(tsRaw);
  if (tsRaw === undefined || tsRaw === '' || !Number.isFinite(ts) || Math.abs(now - ts) > 300) throw new Error('REPLAY_REJECTED: timestamp outside 300s window');
  const payload = JSON.parse(event.rawBody);
  const handler = deps.handlers && deps.handlers[payload.type];
  if (typeof handler !== 'function') return { status: 'ignored', eventId: payload.id };
  try {
    return { status: 'ok', eventId: payload.id, result: handler(payload) };
  } catch (err) {
    deps.dlq.push({ eventId: payload.id, type: payload.type, error: err instanceof Error ? err.message : String(err), payload });
    return { status: 'dlq', eventId: payload.id };
  }
}
module.exports = { routeWebhook };
`
  );
  const passRes = webhookContract.verifyParity(cleanCandidate);
  assert.equal(passRes.ok, true, JSON.stringify(passRes.results));

  const skipsReplayWindow = withTempJs(
    t,
    `
const crypto = require('node:crypto');
function routeWebhook(event, deps) {
  const sig = event.headers['x-webhook-signature'];
  const ts = event.headers['x-webhook-timestamp'];
  const exp = crypto.createHmac('sha256', deps.secret).update(\`\${ts}.\${event.rawBody}\`).digest('hex');
  if (!sig || sig !== exp) throw new Error('UNAUTHORIZED: invalid webhook signature');
  const payload = JSON.parse(event.rawBody);
  return { status: 'ok', eventId: payload.id, result: deps.handlers[payload.type](payload) };
}
module.exports = { routeWebhook };
`
  );
  const failRes = webhookContract.verifyParity(skipsReplayWindow);
  assert.equal(failRes.ok, false);
});
