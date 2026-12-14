#!/usr/bin/env node
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ConfigError, resolveLlmConfig, callLlm } = require('./llm-client.js');
const { validateLiveScenarios, gradeScenarioOutput } = require('./live-grader.js');

const VALID_TIERS = new Set(['lite', 'full', 'ultra']);
const REPO_ROOT = path.join(__dirname, '..');

function printHelp(stream = console.log) {
  stream(
    [
      'Usage: node evals/run-live-eval.js --live [options]',
      '',
      'Run live LLM evaluations of skills/reducer/SKILL.md against evals/live-scenarios.json.',
      'Writes a reproducible binary pass/fail JSON trace artifact for error analysis.',
      '',
      'Options:',
      '  --live                 Required opt-in flag to execute live API calls',
      '  --provider <name>      LLM provider: gemini | openai',
      '  --model <name>         Model identifier (defaults: gemini-2.5-flash / gpt-4o-mini)',
      '  --key <api-key>        API key (or set GEMINI_API_KEY / GOOGLE_API_KEY / OPENAI_API_KEY)',
      '  --base-url <url>       Override API base URL (supports local OpenAI-compatible servers)',
      '  --tier <tier>          Reducer intensity tier: lite | full | ultra (default: full)',
      '  --scenario <id,...>    Filter scenarios by id (repeatable or comma-separated)',
      '  --output, -o <path>    Write JSON trace artifact to path',
      '  --timeout-ms <ms>      Per-request HTTP timeout in ms (default: 120000)',
      '  -h, --help             Show this help message',
    ].join('\n')
  );
}

function parseArgs(argv) {
  const opts = {
    live: false,
    help: false,
    tier: 'full',
    scenarios: [],
    timeoutMs: 120000,
  };

  function nextValue(flag, i) {
    if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
      throw new ConfigError(`Missing value for ${flag}`);
    }
    return argv[i + 1];
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--live') {
      opts.live = true;
    } else if (arg === '--provider') {
      opts.provider = nextValue(arg, i);
      i += 1;
    } else if (arg === '--model') {
      opts.model = nextValue(arg, i);
      i += 1;
    } else if (arg === '--key') {
      opts.apiKey = nextValue(arg, i);
      i += 1;
    } else if (arg === '--base-url') {
      opts.baseUrl = nextValue(arg, i);
      i += 1;
    } else if (arg === '--tier') {
      opts.tier = nextValue(arg, i).trim().toLowerCase();
      i += 1;
    } else if (arg === '--scenario') {
      const val = nextValue(arg, i);
      opts.scenarios.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
      i += 1;
    } else if (arg === '--output' || arg === '-o') {
      opts.output = nextValue(arg, i);
      i += 1;
    } else if (arg === '--timeout-ms') {
      const parsed = Number(nextValue(arg, i));
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new ConfigError('--timeout-ms must be a positive number.');
      }
      opts.timeoutMs = parsed;
      i += 1;
    } else {
      throw new ConfigError(`Unknown argument: ${arg}`);
    }
  }

  if (!VALID_TIERS.has(opts.tier)) {
    throw new ConfigError(`Invalid --tier "${opts.tier}". Expected lite, full, or ultra.`);
  }
  return opts;
}

function computeSha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function buildUserPrompt(scenario, originalContent, tier) {
  const formatInstruction =
    scenario.type === 'code'
      ? 'Return ONLY the reduced CommonJS JavaScript module preserving the exact module.exports function signature and runtime behavior. Do not include prose commentary outside the code.'
      : 'Return ONLY the reduced Markdown artifact with zero throat-clearing, zero hedging qualifiers, zero reverb buzzwords, and no meta-commentary.';

  return [
    `Apply /reducer ${tier} to the following ${scenario.type} artifact (${scenario.fixture}).`,
    formatInstruction,
    '',
    '--- BEGIN ARTIFACT ---',
    originalContent,
    '--- END ARTIFACT ---',
  ].join('\n');
}

function defaultTracePath(repoRoot, provider, model, timestampIso) {
  const safeModel = model.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const safeTs = timestampIso.replace(/[:.]/g, '-');
  return path.join(repoRoot, 'evals', 'results', `live-${provider}-${safeModel}-${safeTs}.json`);
}

async function runLiveEval(opts, options = {}) {
  const repoRoot = options.repoRoot || REPO_ROOT;
  const env = options.env || process.env;
  const log = options.silent ? () => {} : console.log;

  if (!opts.live) {
    throw new ConfigError('Live LLM evaluation is opt-in. Pass --live to execute API calls (run with --help for usage).');
  }

  const llmConfig = resolveLlmConfig(opts, env);
  const skillRelPath = 'skills/reducer/SKILL.md';
  const skillAbsPath = path.join(repoRoot, skillRelPath);
  if (!fs.existsSync(skillAbsPath)) {
    throw new ConfigError(`Missing skill prompt: ${skillRelPath}`);
  }
  const skillText = fs.readFileSync(skillAbsPath, 'utf8');
  const skillSha256 = computeSha256(skillText);

  const scenariosPath = options.scenariosPath || path.join(repoRoot, 'evals', 'live-scenarios.json');
  const allScenarios = JSON.parse(fs.readFileSync(scenariosPath, 'utf8'));
  const schemaErr = validateLiveScenarios(allScenarios);
  if (schemaErr) {
    throw new ConfigError(`Invalid live scenarios file: ${schemaErr}`);
  }

  let selected = allScenarios;
  if (opts.scenarios && opts.scenarios.length > 0) {
    const wanted = new Set(opts.scenarios);
    const known = new Set(allScenarios.map((s) => s.id));
    const unknown = [...wanted].filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new ConfigError(`Unknown --scenario id(s): ${unknown.join(', ')}`);
    }
    selected = allScenarios.filter((s) => wanted.has(s.id));
  }

  const startedIso = new Date().toISOString();
  const traces = [];

  log(`Running live reducer eval (${llmConfig.provider} / ${llmConfig.model}, tier=${opts.tier}, scenarios=${selected.length})`);

  for (const sc of selected) {
    const fixtureAbs = path.join(repoRoot, sc.fixture);
    const originalContent = fs.readFileSync(fixtureAbs, 'utf8');
    const userPrompt = buildUserPrompt(sc, originalContent, opts.tier);
    const t0 = Date.now();

    let rawOutput = '';
    let apiError = null;
    try {
      rawOutput = await callLlm(llmConfig, {
        systemPrompt: skillText,
        userPrompt,
        timeoutMs: opts.timeoutMs,
      });
    } catch (err) {
      apiError = err instanceof Error ? err.message : String(err);
    }
    const latencyMs = Date.now() - t0;

    if (apiError) {
      traces.push({
        id: sc.id,
        fixture: sc.fixture,
        type: sc.type,
        passed: false,
        firstFailure: 'api_error',
        apiError,
        checks: { api_call: false },
        details: {},
        metrics: {
          originalChars: originalContent.length,
          reducedChars: 0,
          originalLines: originalContent.split(/\r?\n/).length,
          reducedLines: 0,
          charReductionPct: 0,
          latencyMs,
        },
        rawOutput: '',
        errorAnalysisTag: '',
      });
      log(`  [FAIL] ${sc.id} (${sc.type}) -> firstFailure=api_error (${apiError})`);
      continue;
    }

    const graded = await gradeScenarioOutput(sc, originalContent, rawOutput, { repoRoot });
    traces.push({
      id: sc.id,
      fixture: sc.fixture,
      type: sc.type,
      passed: graded.passed,
      firstFailure: graded.firstFailure,
      apiError: null,
      checks: { api_call: true, ...graded.checks },
      details: graded.details,
      metrics: { ...graded.metrics, latencyMs },
      rawOutput,
      errorAnalysisTag: '',
    });

    const tag = graded.passed ? 'PASS' : 'FAIL';
    const note = graded.passed
      ? `-${graded.metrics.charReductionPct}% chars, ${latencyMs}ms`
      : `firstFailure=${graded.firstFailure}`;
    log(`  [${tag}] ${sc.id} (${sc.type}) -> ${note}`);
  }

  const passedCount = traces.filter((t) => t.passed).length;
  const total = traces.length;
  const report = {
    schemaVersion: '1.0.0',
    executionMode: 'live',
    timestamp: startedIso,
    provider: llmConfig.provider,
    model: llmConfig.model,
    tier: opts.tier,
    skillPath: skillRelPath,
    skillSha256,
    summary: {
      total,
      passed: passedCount,
      failed: total - passedCount,
      passRate: total > 0 ? Number((passedCount / total).toFixed(4)) : 0,
    },
    traces,
  };

  const outPath = opts.output
    ? path.resolve(process.cwd(), opts.output)
    : defaultTracePath(repoRoot, llmConfig.provider, llmConfig.model, startedIso);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  log(`\nResult: ${passedCount}/${total} passed (${(report.summary.passRate * 100).toFixed(1)}%)`);
  log(`Trace written to: ${outPath}`);
  return { report, outputPath: outPath };
}

async function main(argv = process.argv.slice(2)) {
  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      printHelp();
      process.exitCode = 0;
      return;
    }
    const { report } = await runLiveEval(opts);
    process.exitCode = report.summary.failed === 0 ? 0 : 1;
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`Config error: ${err.message}`);
      process.exitCode = 2;
      return;
    }
    console.error(`Eval error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  parseArgs,
  buildUserPrompt,
  computeSha256,
  runLiveEval,
};
