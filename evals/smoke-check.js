#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifyParity } = require('./parity-test.js');

function normalize(text) {
  return text.toLowerCase().replace(/[\s\-_]/g, '');
}

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function isValidKeywordArray(arr) {
  return (
    Array.isArray(arr) &&
    arr.length > 0 &&
    arr.every((item) => isNonEmptyString(item) && normalize(item).length > 0)
  );
}

function validateScenarios(scenarios) {
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    return 'evals/smoke-scenarios.json must be a non-empty JSON array.';
  }

  for (let i = 0; i < scenarios.length; i += 1) {
    const sc = scenarios[i];
    if (!sc || typeof sc !== 'object') {
      return `Scenario[${i}] must be an object.`;
    }
    if (!isNonEmptyString(sc.fixture)) {
      return `Scenario[${i}] is missing a non-empty "fixture" string.`;
    }
    if (!isNonEmptyString(sc.type)) {
      return `Scenario[${i}] (${sc.fixture}) is missing a non-empty "type" string.`;
    }
    if (!isNonEmptyString(sc.referenceCore)) {
      return `Scenario[${i}] (${sc.fixture}) is missing a non-empty "referenceCore" string.`;
    }
    if (!Array.isArray(sc.criticalConstraints) || sc.criticalConstraints.length === 0) {
      return `Scenario[${i}] (${sc.fixture}) must have a non-empty "criticalConstraints" array.`;
    }

    for (let j = 0; j < sc.criticalConstraints.length; j += 1) {
      const c = sc.criticalConstraints[j];
      if (!c || typeof c !== 'object') {
        return `Scenario[${i}].criticalConstraints[${j}] must be an object.`;
      }
      if (!isNonEmptyString(c.name)) {
        return `Scenario[${i}].criticalConstraints[${j}] is missing a non-empty "name".`;
      }
      if (!isValidKeywordArray(c.keywords)) {
        return `Scenario[${i}].criticalConstraints[${j}] (${c.name}) must have a non-empty "keywords" array with non-punctuation terms.`;
      }
      if (c.fixtureKeywords !== undefined && !isValidKeywordArray(c.fixtureKeywords)) {
        return `Scenario[${i}].criticalConstraints[${j}] (${c.name}) has invalid "fixtureKeywords" (must be non-empty array with non-punctuation terms).`;
      }
    }
  }

  return null;
}

function verifyReferenceCodeParity(referenceCore) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reducer-smoke-'));
  try {
    const tmpFile = path.join(tmpDir, 'reference-core.js');
    fs.writeFileSync(tmpFile, referenceCore, 'utf8');
    return verifyParity(tmpFile);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runSmokeCheck(
  scenariosPath = path.join(__dirname, 'smoke-scenarios.json'),
  options = {}
) {
  const repoRoot = options.repoRoot || path.join(__dirname, '..');
  const log = options.silent ? () => {} : console.log;
  const logError = options.silent ? () => {} : console.error;
  const errors = [];

  function fail(msg) {
    errors.push(msg);
    logError(msg);
  }

  if (!fs.existsSync(scenariosPath) || !fs.statSync(scenariosPath).isFile()) {
    fail(`Missing scenario file: ${scenariosPath}`);
    return { ok: false, errors };
  }

  let scenarios;
  try {
    scenarios = JSON.parse(fs.readFileSync(scenariosPath, 'utf8'));
  } catch (err) {
    fail(`Malformed scenarios JSON: ${err.message}`);
    return { ok: false, errors };
  }

  const schemaError = validateScenarios(scenarios);
  if (schemaError) {
    fail(`Schema validation failed: ${schemaError}`);
    return { ok: false, errors };
  }

  log('===============================================================');
  log('    REDUCER DETERMINISTIC FIXTURE & CONSTRAINT SMOKE CHECK     ');
  log('===============================================================\n');

  let allPassed = true;

  for (const sc of scenarios) {
    const filePath = path.join(repoRoot, sc.fixture);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      fail(`Fixture file not found or not a file: ${sc.fixture}`);
      allPassed = false;
      continue;
    }

    const originalContent = fs.readFileSync(filePath, 'utf8');
    if (originalContent.trim().length === 0) {
      fail(`Fixture file is empty: ${sc.fixture}`);
      allPassed = false;
      continue;
    }

    const referenceCore = sc.referenceCore;
    const origNormalized = normalize(originalContent);
    const refNormalized = normalize(referenceCore);

    log(`Fixture: ${sc.fixture}`);
    let fixtureFailed = false;

    if (referenceCore.length >= originalContent.length) {
      fail(
        `  [FAIL] referenceCore (${referenceCore.length} chars) is not shorter than fixture (${originalContent.length} chars).`
      );
      fixtureFailed = true;
      allPassed = false;
    } else {
      log(
        `  [PASS] Static referenceCore (${referenceCore.length} chars) < fixture (${originalContent.length} chars)`
      );
    }

    for (const c of sc.criticalConstraints) {
      const fixtureTerms = c.fixtureKeywords ?? c.keywords;
      const fixtureOk = fixtureTerms.every((kw) => origNormalized.includes(normalize(kw)));
      const refOk = c.keywords.every((kw) => refNormalized.includes(normalize(kw)));

      if (fixtureOk && refOk) {
        log(`  [PASS] Constraint "${c.name}" verified in fixture and referenceCore`);
      } else {
        if (!fixtureOk) {
          fail(`  [FAIL] Constraint "${c.name}" missing expected terms in fixture`);
        }
        if (!refOk) {
          fail(`  [FAIL] Constraint "${c.name}" missing expected terms in referenceCore`);
        }
        fixtureFailed = true;
        allPassed = false;
      }
    }

    if (sc.fixture === 'evals/fixtures/verbose-module.js' || sc.type === 'code') {
      const codeParity = verifyReferenceCodeParity(referenceCore);
      if (codeParity.ok) {
        log(`  [PASS] Executable parity verified for ${sc.fixture} referenceCore`);
      } else {
        for (const entry of codeParity.results.filter((r) => !r.ok)) {
          fail(`  [FAIL] referenceCore parity (${entry.name}): ${entry.error}`);
        }
        fixtureFailed = true;
        allPassed = false;
      }
    }

    log(`  => Status: ${fixtureFailed ? 'FAILED' : 'PASSED'}\n`);
  }

  log('--- Baseline Parity Contract Check ---');
  const parityResult = verifyParity();
  for (const entry of parityResult.results) {
    if (entry.ok) {
      log(`  [PASS] ${entry.name}`);
    } else {
      fail(`  [FAIL] ${entry.name}: ${entry.error}`);
    }
  }
  if (!parityResult.ok) {
    allPassed = false;
  }

  log('\n===============================================================');
  if (allPassed) {
    log('SMOKE CHECK PASSED: Fixtures, reference constraints, and parity verified.');
  } else {
    logError('SMOKE CHECK FAILED: One or more deterministic checks failed.');
  }

  return { ok: allPassed, errors };
}

function main() {
  const result = runSmokeCheck();
  process.exit(result.ok ? 0 : 1);
}

if (require.main === module) {
  main();
}

module.exports = { runSmokeCheck, validateScenarios, normalize };
