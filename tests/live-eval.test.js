const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { computeSha256 } = require('../evals/run-live-eval.js');

const REPO_ROOT = path.join(__dirname, '..');
const RUNNER_PATH = path.join(REPO_ROOT, 'evals', 'run-live-eval.js');

function startMockServer(t, handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => handler(req, res, body));
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      t.after(() => server.close());
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

function runCli(args, envOverrides = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.GEMINI_API_KEY;
  delete cleanEnv.GOOGLE_API_KEY;
  delete cleanEnv.OPENAI_API_KEY;
  delete cleanEnv.OPENAI_BASE_URL;
  return spawnSync('node', [RUNNER_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...cleanEnv, ...envOverrides },
  });
}

function runCliAsync(args, envOverrides = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.GEMINI_API_KEY;
  delete cleanEnv.GOOGLE_API_KEY;
  delete cleanEnv.OPENAI_API_KEY;
  delete cleanEnv.OPENAI_BASE_URL;
  return new Promise((resolve, reject) => {
    const child = spawn('node', [RUNNER_PATH, ...args], {
      cwd: REPO_ROOT,
      env: { ...cleanEnv, ...envOverrides },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function makeTempPath(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reducer-live-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, name);
}

const GOOD_MEMO =
  '### Heartbeat\nDeliver SSO-authenticated customer invoices within 200ms SLA.\n- SSO authentication\n- 200ms invoice SLA';

const REVERB_MEMO =
  'Needless to say, deliver a seamless and robust SSO authentication and 200ms invoice SLA.';

const GOOD_VERBOSE_CODE = `\`\`\`js
function processPaymentTransaction(req, db) {
  if (!req || !req.headers || !req.headers['x-signature']) throw new Error('UNAUTHORIZED: missing cryptographic signature');
  const k = req.headers['idempotency-key'];
  if (!k) throw new Error('BAD_REQUEST: missing idempotency key');
  if (db.hasProcessed(k)) return { status: 200, message: 'Duplicate transaction safely ignored' };
  if (!req.url || typeof req.url !== 'string' || !req.url.startsWith('https://')) throw new Error('SECURITY_VIOLATION: TLS 1.3 required');
  return db.commit(req.payload);
}
module.exports = { processPaymentTransaction };
\`\`\``;

const BROKEN_VERBOSE_CODE = `\`\`\`js
function processPaymentTransaction(req, db) {
  // x-signature idempotency-key hasProcessed https:// SECURITY_VIOLATION
  return db.commit(req.payload);
}
module.exports = { processPaymentTransaction };
\`\`\``;

test('CLI config guards exit 2 without writing output file', (t) => {
  const outPath = makeTempPath(t, 'should-not-exist.json');

  const cases = [
    ['-o', outPath],
    ['--live', '-o', outPath],
    ['--live', '--provider', 'gemini', '--key', 'mock-key', '-o', outPath],
    ['--live', '--provider', 'openai', '--key', '', '-o', outPath],
    ['--live', '--provider', 'openai', '-o', outPath],
    ['--live', '--provider', 'openai', '--base-url', 'http://127.0.0.1:9', '--scenario', 'does-not-exist', '-o', outPath],
    ['--live', '--tier', 'bogus', '-o', outPath],
  ];

  for (const args of cases) {
    const res = runCli(args);
    assert.equal(res.status, 2, `Expected exit 2 for [${args.join(' ')}], got ${res.status}\n${res.stderr}`);
    assert.equal(fs.existsSync(outPath), false, `Output file must not be created on config error`);
  }

  const helpRes = runCli(['--help']);
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /--live/);
});

test('end-to-end --live OpenAI-compatible HTTP run grades prose + fenced code and writes SKILL.md SHA trace', async (t) => {
  const seenHeaders = [];
  const seenSystems = [];
  const baseUrl = await startMockServer(t, (req, res, body) => {
    seenHeaders.push(req.headers.authorization);
    const parsed = JSON.parse(body);
    seenSystems.push(parsed.messages[0].content);
    const prompt = parsed.messages[1].content;
    const content = prompt.includes('verbose-module.js') ? GOOD_VERBOSE_CODE : GOOD_MEMO;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });

  const outPath = makeTempPath(t, 'openai-trace.json');
  const res = await runCliAsync([
    '--live',
    '--provider', 'openai',
    '--model', 'mock-gpt',
    '--key', 'sk-real-test-123',
    '--base-url', baseUrl,
    '--scenario', 'verbose-memo,verbose-module',
    '-o', outPath,
  ]);

  assert.equal(res.status, 0, `Expected exit 0:\n${res.stdout}\n${res.stderr}`);
  assert.deepEqual(seenHeaders, ['Bearer sk-real-test-123', 'Bearer sk-real-test-123']);

  const expectedSkill = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'reducer', 'SKILL.md'), 'utf8');
  assert.equal(seenSystems[0], expectedSkill);

  const trace = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(trace.executionMode, 'live');
  assert.equal(trace.provider, 'openai');
  assert.equal(trace.model, 'mock-gpt');
  assert.equal(trace.skillSha256, computeSha256(expectedSkill));
  assert.equal(trace.summary.total, 2);
  assert.equal(trace.summary.passed, 2);
  assert.equal(trace.summary.failed, 0);
  assert.equal(trace.traces[0].firstFailure, null);
  assert.equal(trace.traces[1].checks.behavioral_parity, true);
});

test('end-to-end --live Gemini HTTP run records firstFailure for reverb, broken code parity, and HTTP 500', async (t) => {
  const seenKeys = [];
  const baseUrl = await startMockServer(t, (req, res, body) => {
    seenKeys.push(req.headers['x-goog-api-key']);
    const parsed = JSON.parse(body);
    const prompt = parsed.contents[0].parts[0].text;

    if (prompt.includes('rfc-rate-limiter.md')) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('upstream error');
      return;
    }
    const text = prompt.includes('verbose-module.js') ? BROKEN_VERBOSE_CODE : REVERB_MEMO;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }));
  });

  const outPath = makeTempPath(t, 'gemini-trace.json');
  const res = await runCliAsync([
    '--live',
    '--provider', 'gemini',
    '--model', 'gemini-2.5-flash',
    '--key', 'AIzaTestLiveKey999',
    '--base-url', baseUrl,
    '--scenario', 'verbose-memo,verbose-module,rfc-rate-limiter',
    '-o', outPath,
  ]);

  assert.equal(res.status, 1, `Expected exit 1 on failed checks, got ${res.status}`);
  assert.equal(seenKeys.length, 3);
  assert.ok(seenKeys.every((k) => k === 'AIzaTestLiveKey999'));

  const trace = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(trace.provider, 'gemini');
  assert.equal(trace.summary.passed, 0);
  assert.equal(trace.summary.failed, 3);

  const byId = Object.fromEntries(trace.traces.map((tr) => [tr.id, tr]));
  assert.equal(byId['verbose-memo'].firstFailure, 'zero_reverb_warnings');
  assert.equal(byId['verbose-module'].firstFailure, 'behavioral_parity');
  assert.equal(byId['rfc-rate-limiter'].firstFailure, 'api_error');
});
