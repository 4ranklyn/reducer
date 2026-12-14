const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const parityScriptPath = path.join(repoRoot, 'evals', 'parity-test.js');

function runParityCli(args = []) {
  return spawnSync('node', [parityScriptPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
}

function withTempCandidate(t, source) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reducer-parity-'));
  t.after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  const candidatePath = path.join(tempDir, 'candidate.js');
  fs.writeFileSync(candidatePath, source, 'utf8');
  return candidatePath;
}

function buildCandidate({
  before = '',
  sigGuard = `if (!req || !req.headers || !req.headers['x-signature']) throw new Error('UNAUTHORIZED: missing cryptographic signature');`,
  idemKey = `const idempotencyKey = req.headers['idempotency-key'];`,
  idemGuard = `if (!idempotencyKey) throw new Error('BAD_REQUEST: missing idempotency key');`,
  dupCheck = `if (db.hasProcessed(idempotencyKey)) return { status: 200, message: 'Duplicate transaction safely ignored' };`,
  tlsGuard = `if (!req.url || typeof req.url !== 'string' || !req.url.startsWith('https://')) throw new Error('SECURITY_VIOLATION: TLS 1.3 required');`,
  commitStmt = `return db.commit(req.payload);`,
} = {}) {
  return [
    'function processPaymentTransaction(req, db) {',
    before,
    sigGuard,
    idemKey,
    idemGuard,
    dupCheck,
    tlsGuard,
    commitStmt,
    '}',
    'module.exports = { processPaymentTransaction };',
  ]
    .filter(Boolean)
    .join('\n');
}

const MISMATCH_CASES = [
  {
    name: 'guard mismatch: drops !req || !req.headers guard',
    expectedStderr: /\[FAIL\] Null request: error type mismatch/,
    source: buildCandidate({
      sigGuard: `if (!req.headers['x-signature']) throw new Error('UNAUTHORIZED: missing cryptographic signature');`,
    }),
  },
  {
    name: 'guard mismatch: drops !req.url guard',
    expectedStderr: /\[FAIL\] Missing URL: throw mismatch/,
    source: buildCandidate({
      tlsGuard: `if (req.url && (typeof req.url !== 'string' || !req.url.startsWith('https://'))) throw new Error('SECURITY_VIOLATION: TLS 1.3 required');`,
    }),
  },
  {
    name: 'output/error mismatch: omits TLS check',
    expectedStderr: /\[FAIL\] Insecure HTTP URL:/,
    source: buildCandidate({ tlsGuard: '' }),
  },
  {
    name: 'output/error mismatch: omits typeof req.url !== string guard',
    expectedStderr: /\[FAIL\] Non-string URL: error type mismatch/,
    source: buildCandidate({
      tlsGuard: `if (!req.url || !req.url.startsWith('https://')) throw new Error('SECURITY_VIOLATION: TLS 1.3 required');`,
    }),
  },
  {
    name: 'error type mismatch: throws plain string instead of Error',
    expectedStderr: /\[FAIL\] Null request: error type mismatch/,
    source: buildCandidate({
      sigGuard: `if (!req || !req.headers || !req.headers['x-signature']) throw 'UNAUTHORIZED: missing cryptographic signature';`,
    }),
  },
  {
    name: 'error type mismatch: throws TypeError instead of Error',
    expectedStderr: /\[FAIL\] Null request: error type mismatch/,
    source: buildCandidate({
      sigGuard: `if (!req || !req.headers || !req.headers['x-signature']) throw new TypeError('UNAUTHORIZED: missing cryptographic signature');`,
    }),
  },
  {
    name: 'idempotency mismatch: checks req.payload.id instead of header',
    expectedStderr: /\[FAIL\] Duplicate Key \(Idempotent\):/,
    source: buildCandidate({
      dupCheck: `if (req.payload && db.hasProcessed(req.payload.id)) return { status: 200, message: 'Duplicate transaction safely ignored' };`,
    }),
  },
  {
    name: 'output mismatch: alters return payload',
    expectedStderr: /\[FAIL\] Valid Payment:/,
    source: buildCandidate({
      commitStmt: `const committed = db.commit(req.payload); return { ...committed, extraField: true };`,
    }),
  },
  {
    name: 'side-effect mismatch: double-commits on duplicate idempotency key',
    expectedStderr: /\[FAIL\] Duplicate Key \(Idempotent\): db\.commit call count mismatch/,
    source: buildCandidate({
      dupCheck: `if (db.hasProcessed(idempotencyKey)) { db.commit(req.payload); return { status: 200, message: 'Duplicate transaction safely ignored' }; }`,
    }),
  },
  {
    name: 'side-effect mismatch: calls db.commit before throwing on insecure URL',
    expectedStderr: /\[FAIL\] Insecure HTTP URL: db\.commit call count mismatch/,
    source: buildCandidate({
      tlsGuard: `if (!req.url || typeof req.url !== 'string' || !req.url.startsWith('https://')) { db.commit(req.payload); throw new Error('SECURITY_VIOLATION: TLS 1.3 required'); }`,
    }),
  },
  {
    name: 'side-effect mismatch: mutates req.headers in place',
    expectedStderr: /\[FAIL\] Valid Payment: request mutation mismatch/,
    source: buildCandidate({
      commitStmt: `req.headers['x-tampered'] = '1'; return db.commit(req.payload);`,
    }),
  },
  {
    name: 'side-effect mismatch: mutates req.payload on duplicate key',
    expectedStderr: /\[FAIL\] Duplicate Key \(Idempotent\): request mutation mismatch/,
    source: buildCandidate({
      dupCheck: `if (db.hasProcessed(idempotencyKey)) { if (req.payload) req.payload.amount = 0; return { status: 200, message: 'Duplicate transaction safely ignored' }; }`,
    }),
  },
  {
    name: 'side-effect mismatch: adds non-enumerable property to req',
    expectedStderr: /\[FAIL\] Valid Payment: request mutation mismatch/,
    source: buildCandidate({
      commitStmt: `Object.defineProperty(req, '_secret', { value: 42, enumerable: false }); return db.commit(req.payload);`,
    }),
  },
  {
    name: 'side-effect mismatch: mutates req with circular reference on throwing path',
    expectedStderr: /\[FAIL\] Missing signature: request mutation mismatch/,
    source: buildCandidate({
      before: `if (req && req.headers && !req.headers['x-signature']) req.self = req;`,
    }),
  },
  {
    name: 'side-effect mismatch: commits altered payload while spoofing return value',
    expectedStderr: /\[FAIL\] Valid Payment:/,
    source: buildCandidate({
      commitStmt: `db.commit({ id: req.payload.id, amount: 9999 }); return { status: 200, committed: { id: req.payload.id, amount: req.payload.amount } };`,
    }),
  },
  {
    name: 'side-effect mismatch: commits non-cloneable payload with function property',
    expectedStderr: /\[FAIL\] Valid Payment:/,
    source: buildCandidate({
      commitStmt: `db.commit({ id: req.payload.id, amount: 100, hook: () => {} }); return { status: 200, committed: { id: req.payload.id, amount: 100 } };`,
    }),
  },
  {
    name: 'export mismatch: missing processPaymentTransaction export',
    expectedStderr: /\[FAIL\] load:/,
    source: 'module.exports = {};',
  },
];

test('parity-test baseline mode exits 0', () => {
  const result = runParityCli();
  assert.equal(result.error, undefined, `Failed to spawn node: ${result.error}`);
  assert.equal(result.status, 0, `Expected exit 0, got ${result.status}\n${result.stderr}`);
});

test('parity-test exits 0 when candidate module matches baseline behavior', (t) => {
  const candidatePath = withTempCandidate(t, buildCandidate());
  const result = runParityCli([candidatePath]);
  assert.equal(result.error, undefined, `Failed to spawn node: ${result.error}`);
  assert.equal(result.status, 0, `Expected exit 0, got ${result.status}\n${result.stderr}`);
});

test('smoke-scenarios.json verbose-module referenceCore passes parity-test', (t) => {
  const scenariosPath = path.join(repoRoot, 'evals', 'smoke-scenarios.json');
  const scenarios = JSON.parse(fs.readFileSync(scenariosPath, 'utf8'));
  const codeScenario = scenarios.find((sc) => sc.fixture === 'evals/fixtures/verbose-module.js');
  assert.ok(codeScenario, 'Expected verbose-module.js scenario in evals/smoke-scenarios.json');

  const candidatePath = withTempCandidate(t, codeScenario.referenceCore);
  const result = runParityCli([candidatePath]);
  assert.equal(result.error, undefined, `Failed to spawn node: ${result.error}`);
  assert.equal(result.status, 0, `Expected exit 0, got ${result.status}\n${result.stderr}`);
});

test('verifyParity clones tc.req per invocation and does not corrupt BASELINE_CASES', (t) => {
  const { verifyParity, BASELINE_CASES } = require(parityScriptPath);
  const snapshotBefore = structuredClone(BASELINE_CASES);

  const mutatingCandidate = withTempCandidate(
    t,
    buildCandidate({
      before: `if (req && req.headers) req.headers['x-injected'] = 'tampered'; if (req && req.payload) req.payload.amount = 999999;`,
      commitStmt: `return db.commit({ id: req.payload.id, amount: 100 });`,
    })
  );

  const parityResult = verifyParity(mutatingCandidate);
  assert.equal(parityResult.ok, false, 'Expected mutating candidate to fail parity check');
  assert.ok(
    parityResult.results.some((r) => !r.ok && /request mutation mismatch/.test(r.error)),
    `Expected request mutation mismatch error, got: ${JSON.stringify(parityResult.results)}`
  );
  assert.deepStrictEqual(BASELINE_CASES, snapshotBefore, 'BASELINE_CASES must not be mutated');

  const baselineAfter = verifyParity();
  assert.equal(baselineAfter.ok, true, 'Baseline check after mutating candidate must still pass');
});

test('parity-test CLI rejects empty candidate argument and extra arguments', () => {
  const emptyRes = runParityCli(['']);
  assert.notEqual(emptyRes.status, 0, 'Empty candidate path must exit non-zero');
  assert.match(emptyRes.stderr, /\[FAIL\] load:/);

  const extraRes = runParityCli(['evals/fixtures/verbose-module.js', 'extra.js']);
  assert.notEqual(extraRes.status, 0, 'Extra CLI argument must exit non-zero');
  assert.match(extraRes.stderr, /\[FAIL\] args:/);
});

for (const tc of MISMATCH_CASES) {
  test(`parity-test exits non-zero on ${tc.name}`, (t) => {
    const candidatePath = withTempCandidate(t, tc.source);
    const result = runParityCli([candidatePath]);
    assert.equal(result.error, undefined, `Failed to spawn node: ${result.error}`);
    assert.notEqual(result.status, 0, `Expected non-zero exit for ${tc.name}, got 0`);
    assert.match(result.stderr, tc.expectedStderr, `Unexpected stderr for ${tc.name}:\n${result.stderr}`);
  });
}
