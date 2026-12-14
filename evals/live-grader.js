const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function normalize(text) {
  return String(text || '').toLowerCase().replace(/[\s\-_]/g, '');
}

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function isValidKeywordList(arr) {
  return Array.isArray(arr) && arr.length > 0 && arr.every((k) => isNonEmptyString(k) && normalize(k).length > 0);
}

function validateLiveScenarios(scenarios) {
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    return 'evals/live-scenarios.json must be a non-empty JSON array.';
  }
  const seenIds = new Set();

  for (let i = 0; i < scenarios.length; i += 1) {
    const sc = scenarios[i];
    if (!sc || typeof sc !== 'object') return `Scenario[${i}] must be an object.`;
    if (!isNonEmptyString(sc.id)) return `Scenario[${i}] is missing a non-empty "id".`;
    if (seenIds.has(sc.id)) return `Duplicate scenario id "${sc.id}".`;
    seenIds.add(sc.id);
    if (!isNonEmptyString(sc.fixture)) return `Scenario "${sc.id}" is missing "fixture".`;
    if (!isNonEmptyString(sc.type)) return `Scenario "${sc.id}" is missing "type".`;
    if (sc.type === 'code' && !isNonEmptyString(sc.parityContract)) {
      return `Code scenario "${sc.id}" must specify a "parityContract" path.`;
    }
    if (!Array.isArray(sc.criticalConstraints) || sc.criticalConstraints.length === 0) {
      return `Scenario "${sc.id}" must have a non-empty "criticalConstraints" array.`;
    }

    for (let j = 0; j < sc.criticalConstraints.length; j += 1) {
      const c = sc.criticalConstraints[j];
      if (!c || typeof c !== 'object' || !isNonEmptyString(c.name)) {
        return `Scenario "${sc.id}".criticalConstraints[${j}] must have a non-empty "name".`;
      }
      const hasKeywords = c.keywords !== undefined;
      const hasAnyOf = c.anyOf !== undefined;
      if (!hasKeywords && !hasAnyOf) {
        return `Constraint "${c.name}" in "${sc.id}" must specify "keywords" or "anyOf".`;
      }
      if (hasKeywords && !isValidKeywordList(c.keywords)) {
        return `Constraint "${c.name}" in "${sc.id}" has invalid "keywords".`;
      }
      if (hasAnyOf && (!Array.isArray(c.anyOf) || c.anyOf.length === 0 || !c.anyOf.every(isValidKeywordList))) {
        return `Constraint "${c.name}" in "${sc.id}" has invalid "anyOf" groups.`;
      }
    }
  }
  return null;
}

function unwrapCodeBlock(rawText) {
  const text = String(rawText || '').trim();
  const match = text.match(/```(?:javascript|js|cjs|mjs)?\s*\r?\n([\s\S]*?)```/i);
  return match ? match[1].trim() : text;
}

function checkConstraint(normalizedText, constraint) {
  if (Array.isArray(constraint.anyOf)) {
    return constraint.anyOf.some((group) =>
      group.every((kw) => normalizedText.includes(normalize(kw)))
    );
  }
  return constraint.keywords.every((kw) => normalizedText.includes(normalize(kw)));
}

function detectReverbWarnings(text, repoRoot = path.join(__dirname, '..')) {
  const patternsPath = path.join(repoRoot, 'hooks', 'reverb-patterns.json');
  if (!fs.existsSync(patternsPath)) return [];

  const patterns = JSON.parse(fs.readFileSync(patternsPath, 'utf8'));
  const warnings = [];
  const lower = String(text || '').toLowerCase();

  for (const pat of patterns.throatClearing || []) {
    if (lower.includes(pat)) warnings.push(`[Throat-Clearing Opener]: "${pat}"`);
  }
  for (const pat of patterns.hedging || []) {
    if (lower.includes(pat)) warnings.push(`[Hedging Qualifier]: "${pat}"`);
  }
  for (const pat of patterns.reverbPhrases || []) {
    if (lower.includes(pat)) warnings.push(`[Reverb Buzzword]: "${pat}"`);
  }
  for (const regexStr of patterns.emptyWrappers || []) {
    if (new RegExp(regexStr, 'i').test(text)) {
      warnings.push(`[Empty Wrapper Section]: ${regexStr}`);
    }
  }
  const headingMatch = String(text || '').match(
    /^(#{1,6})\s+([^\n]+)\n+\s*(?:this section|this document|here we discuss|this is)\s+(?:an?\s+)?\2/im
  );
  if (headingMatch) {
    warnings.push(`[Restated Heading]: "${headingMatch[2]}"`);
  }
  return warnings;
}

async function runCodeParityContract(contractRelPath, candidateCode, repoRoot) {
  const contractAbs = path.join(repoRoot, contractRelPath);
  const contract = require(contractAbs);
  if (!contract || typeof contract.verifyParity !== 'function') {
    throw new Error(`Contract ${contractRelPath} must export verifyParity`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reducer-live-'));
  try {
    const tmpFile = path.join(tmpDir, 'candidate.js');
    fs.writeFileSync(tmpFile, candidateCode, 'utf8');
    return await contract.verifyParity(tmpFile);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function gradeScenarioOutput(scenario, originalContent, rawOutput, options = {}) {
  const repoRoot = options.repoRoot || path.join(__dirname, '..');
  const candidateText = scenario.type === 'code' ? unwrapCodeBlock(rawOutput) : String(rawOutput || '').trim();
  const normalizedCandidate = normalize(candidateText);

  const nonEmpty = candidateText.length > 0;
  const shorterThanOriginal = nonEmpty && candidateText.length < originalContent.length;

  const failedConstraints = [];
  for (const c of scenario.criticalConstraints) {
    if (!checkConstraint(normalizedCandidate, c)) {
      failedConstraints.push(c.name);
    }
  }
  const constraintsSurvived = failedConstraints.length === 0;

  const checks = {
    non_empty: nonEmpty,
    shorter_than_original: shorterThanOriginal,
    constraints_survived: constraintsSurvived,
  };
  const details = { failedConstraints };

  if (scenario.type !== 'code') {
    const reverbWarnings = detectReverbWarnings(candidateText, repoRoot);
    checks.zero_reverb_warnings = reverbWarnings.length === 0;
    details.reverbWarnings = reverbWarnings;
  } else {
    let parityResult;
    if (!nonEmpty) {
      parityResult = { ok: false, results: [{ name: 'empty', ok: false, error: 'Empty code output' }] };
    } else {
      parityResult = await runCodeParityContract(scenario.parityContract, candidateText, repoRoot);
    }
    checks.behavioral_parity = Boolean(parityResult.ok);
    details.parityFailures = (parityResult.results || [])
      .filter((r) => !r.ok)
      .map((r) => `${r.name}: ${r.error}`);
  }

  const orderedKeys = Object.keys(checks);
  const firstFailure = orderedKeys.find((k) => !checks[k]) || null;
  const passed = firstFailure === null;

  const origChars = originalContent.length;
  const reducedChars = candidateText.length;
  const origLines = originalContent.split(/\r?\n/).length;
  const reducedLines = candidateText ? candidateText.split(/\r?\n/).length : 0;
  const charReductionPct = origChars > 0 ? Number((((origChars - reducedChars) / origChars) * 100).toFixed(1)) : 0;

  return {
    passed,
    firstFailure,
    checks,
    details,
    metrics: {
      originalChars: origChars,
      reducedChars,
      originalLines: origLines,
      reducedLines,
      charReductionPct,
    },
    evaluatedOutput: candidateText,
  };
}

module.exports = {
  normalize,
  validateLiveScenarios,
  unwrapCodeBlock,
  checkConstraint,
  detectReverbWarnings,
  runCodeParityContract,
  gradeScenarioOutput,
};
