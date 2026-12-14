const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const smokeScriptPath = path.join(repoRoot, 'evals', 'smoke-check.js');
const { runSmokeCheck, validateScenarios } = require(smokeScriptPath);

function writeTempScenarios(t, payload) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reducer-smoke-test-'));
  t.after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  const filePath = path.join(tempDir, 'scenarios.json');
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
  return filePath;
}

test('smoke-check CLI exits 0 on repo smoke-scenarios.json', () => {
  const result = spawnSync('node', [smokeScriptPath], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(result.error, undefined, `Failed to spawn node: ${result.error}`);
  assert.equal(result.status, 0, `Expected exit 0, got ${result.status}\n${result.stderr}`);
  assert.match(result.stdout, /Executable parity verified for evals\/fixtures\/verbose-module\.js referenceCore/);
});

test('runSmokeCheck fails when verbose-module referenceCore has keywords only in broken comments', (t) => {
  const scenarios = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'evals', 'smoke-scenarios.json'), 'utf8')
  );
  const codeSc = scenarios.find((sc) => sc.fixture === 'evals/fixtures/verbose-module.js');
  codeSc.referenceCore = '// x-signature signature idempotencykey hasprocessed https:// security_violation {{{';

  const scenariosFile = writeTempScenarios(t, scenarios);
  const res = runSmokeCheck(scenariosFile, { silent: true });
  assert.equal(res.ok, false, 'Expected broken code referenceCore to fail smoke check');
  assert.ok(
    res.errors.some((e) => /referenceCore parity/.test(e)),
    `Expected referenceCore parity failure, got: ${JSON.stringify(res.errors)}`
  );
});

test('runSmokeCheck fails cleanly when fixture path points to a directory', (t) => {
  const scenariosFile = writeTempScenarios(t, [
    {
      fixture: 'evals/fixtures',
      type: 'memo',
      criticalConstraints: [{ name: 'test', keywords: ['abc'] }],
      referenceCore: 'abc',
    },
  ]);

  const res = runSmokeCheck(scenariosFile, { silent: true });
  assert.equal(res.ok, false, 'Expected directory fixture to fail smoke check');
  assert.ok(
    res.errors.some((e) => /not found or not a file/.test(e)),
    `Expected non-file fixture error, got: ${JSON.stringify(res.errors)}`
  );
});

test('validateScenarios rejects missing type and punctuation-only keywords', () => {
  const missingTypeErr = validateScenarios([
    {
      fixture: 'evals/fixtures/verbose-memo.md',
      criticalConstraints: [{ name: 'c1', keywords: ['sso'] }],
      referenceCore: 'sso',
    },
  ]);
  assert.match(missingTypeErr, /missing a non-empty "type"/);

  const punctKeywordErr = validateScenarios([
    {
      fixture: 'evals/fixtures/verbose-memo.md',
      type: 'memo',
      criticalConstraints: [{ name: 'c1', keywords: ['---'] }],
      referenceCore: 'sso',
    },
  ]);
  assert.match(punctKeywordErr, /non-punctuation terms/);
});
