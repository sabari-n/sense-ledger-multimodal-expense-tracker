/**
 * SenseLedger eval suite.
 *
 *   npm run eval                                  both suites, models from .env, vs baseline / last run
 *   npm run eval -- extraction --model gemma3:4b,llama3.2:1b
 *   npm run eval -- agent --model qwen2.5:7b --judge-model llama3.1:8b
 *   npm run eval -- agent --filter balance --verbose
 *   npm run eval -- --save-baseline               make this run the committed reference
 *   npm run eval -- compare runs/agent/A.json runs/agent/B.json
 *
 * Exit code: 0 = no regressions, 1 = a case that passed in the reference run fails now, 2 = setup error.
 * See evals/README.md.
 */
import path from 'path';
import { parseArgs } from 'util';
import { Ollama } from 'ollama';
import { env } from '../src/config/env.js';
import { logger } from '../src/config/logger.js';
import { prepareEvalDb, EVAL_DB_NAME } from './lib/eval-db.js';
import { saveRun, saveBaseline, loadRun, referenceFor, compareRuns, gitInfo, RUN_SCHEMA } from './lib/runs.js';

// Nothing above may import the app's models: prepareEvalDb() must switch the DB first.

const SUITES = ['extraction', 'agent'];
const C = { dim: '\x1b[2m', bold: '\x1b[1m', green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', reset: '\x1b[0m' };
const color = (c, s) => (process.stdout.isTTY ? `${C[c]}${s}${C.reset}` : s);

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    model: { type: 'string' },
    'judge-model': { type: 'string' },
    'no-judge': { type: 'boolean', default: false },
    repeat: { type: 'string', default: '1' },
    filter: { type: 'string' },
    against: { type: 'string', default: 'auto' },
    'save-baseline': { type: 'boolean', default: false },
    'no-fail': { type: 'boolean', default: false },
    verbose: { type: 'boolean', short: 'v', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (opts.help) {
  console.log((await import('fs')).readFileSync(new URL(import.meta.url), 'utf8').match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, ''));
  process.exit(0);
}

// ─── Reporting ────────────────────────────────────────────────────────────────

const secs = (ms) => (ms == null ? '-' : `${(ms / 1000).toFixed(1)}s`);

function printCase(suite, c) {
  const mark = c.pass ? color('green', '✓') : color('red', '✗');
  const rate = c.pass_rate > 0 && c.pass_rate < 1 ? color('yellow', ` (${Math.round(c.pass_rate * 100)}% of runs)`) : '';
  const why = c.failed.length ? color('red', ` ${c.failed.join(', ')}`) : '';
  if (suite === 'extraction') {
    const raw = c.raw_pass ? 'raw ok' : `raw miss(${c.raw_failed.join(',')})`;
    console.log(`  ${mark} ${c.id.padEnd(34)} ${secs(c.ms).padStart(6)}  ${color('dim', raw.padEnd(28))}${why}${rate}`);
    if (opts.verbose || !c.pass) console.log(color('dim', `      raw:   ${c.brief.raw ?? c.error}\n      final: ${c.brief.final ?? ''}`));
  } else {
    const judge = c.judge ? color('dim', ` judge:${c.judge.verdict}`) : '';
    console.log(`  ${mark} ${c.id.padEnd(34)} ${secs(c.ms).padStart(6)}  ${color('dim', c.outcome.padEnd(11))}${judge}${why}${rate}`);
    if (opts.verbose || !c.pass) {
      console.log(color('dim', `      Q: ${c.question}`));
      for (const s of c.steps) console.log(color('dim', `      ${s.ok ? '→' : '✗'} ${s.tool}(${JSON.stringify(s.arguments)})${s.ok ? '' : ' ' + s.error}`));
      console.log(color('dim', `      A: ${c.answer}`));
      for (const x of c.checks) console.log(color('red', `      · ${x.name}: ${x.detail}`));
      if (c.judge && c.judge.verdict !== 'pass') console.log(color('yellow', `      · judge ${c.judge.verdict}: ${c.judge.reason}`));
    }
  }
}

function printSummary(run) {
  const s = run.summary;
  const extra = run.suite === 'extraction'
    ? ` · raw ${s.raw_passed}/${s.total} (${s.raw_accuracy}%)`
    : ` · checks ${s.checks_passed}/${s.total}${run.judge_model ? ` · judge errors ${s.judge_errors_passed}` : ' · judge off'}`;
  console.log(`\n  ${color('bold', `${s.passed}/${s.total} passed (${s.accuracy}%)`)}${extra} · median ${secs(s.median_ms)} · p90 ${secs(s.p90_ms)}`);
}

/** @returns {number} regressions */
function printComparison(run, ref) {
  if (!ref) {
    console.log(color('dim', '  No earlier run or baseline to compare with. Save one with --save-baseline.'));
    return 0;
  }
  const prev = loadRun(ref.file);
  const d = compareRuns(prev, run);
  const delta = (d.after.accuracy - d.before.accuracy).toFixed(1);
  const sign = delta > 0 ? color('green', `+${delta}`) : delta < 0 ? color('red', delta) : '±0';
  console.log(`\n  vs ${ref.kind} ${color('dim', `${path.basename(ref.file)} (${prev.git?.commit ?? '?'}${prev.git?.dirty ? '+dirty' : ''})`)}:` +
    ` ${d.before.passed}/${d.before.total} → ${d.after.passed}/${d.after.total} (${sign} pts)`);
  if (d.changed.length) console.log(color('dim', `  changed since then: ${d.changed.join(', ')}`));
  for (const r of d.regressed) console.log(color('red', `    ▼ regressed  ${r.id}: ${r.failed.join(', ')}`));
  for (const r of d.improved) console.log(color('green', `    ▲ improved   ${r.id}`));
  if (d.added.length) console.log(color('dim', `    + new cases: ${d.added.join(', ')}`));
  if (d.removed.length && !run.filter) console.log(color('dim', `    - removed cases: ${d.removed.join(', ')}`));

  // Tags whose accuracy moved, so a regression can be read as "transfers got worse".
  const tags = Object.entries(d.after.by_tag || {})
    .map(([t, v]) => [t, v, d.before.by_tag?.[t]])
    .filter(([, v, b]) => opts.verbose || (b && b.accuracy !== v.accuracy));
  if (tags.length) {
    console.log(color('dim', '  by tag:'));
    for (const [t, v, b] of tags) console.log(color('dim', `    ${t.padEnd(20)} ${b ? `${b.passed}/${b.total} → ` : ''}${v.passed}/${v.total}`));
  }
  if (!d.regressed.length && !d.improved.length) console.log(color('dim', '    no case changed result'));
  return d.regressed.length;
}

// ─── compare subcommand ───────────────────────────────────────────────────────

if (positionals[0] === 'compare') {
  const [a, b] = positionals.slice(1);
  if (!a || !b) {
    console.error('Usage: npm run eval -- compare <before.json> <after.json>');
    process.exit(2);
  }
  const after = loadRun(b);
  console.log(`=== ${after.suite} · ${after.model}`);
  printSummary(after);
  const regressions = printComparison(after, { kind: 'run', file: a });
  process.exit(regressions && !opts['no-fail'] ? 1 : 0);
}

// ─── Run ──────────────────────────────────────────────────────────────────────

const suites = positionals.length ? positionals : SUITES;
for (const s of suites) {
  if (!SUITES.includes(s)) {
    console.error(`Unknown suite "${s}". Suites: ${SUITES.join(', ')}, or "compare".`);
    process.exit(2);
  }
}
const repeat = Math.max(1, parseInt(opts.repeat, 10) || 1);
const models = (suite) => (opts.model ? opts.model.split(',').map((m) => m.trim()).filter(Boolean) : [suite === 'agent' ? env.agent.model : env.ollama.model]);
const matchesFilter = (c) => !opts.filter || [c.id, ...(c.tags || [])].some((t) => t.toLowerCase().includes(opts.filter.toLowerCase()));

// The app logs every question and DB step at info level; keep the eval output readable.
if (!opts.verbose) logger.info = logger.debug = () => {};

const ollama = new Ollama({ host: env.ollama.host });
const chat = (req) => ollama.chat(req);

async function loadModel(model) {
  try {
    await ollama.chat({ model, messages: [{ role: 'user', content: 'hi' }], options: { num_predict: 1 } });
    return true;
  } catch (err) {
    console.log(color('red', `  skipped: ${err.message} (run: ollama pull ${model})`));
    return false;
  }
}
const unloadModel = (model) => ollama.generate({ model, prompt: '', keep_alive: 0 }).catch(() => {});

let db;
let regressions = 0;
let failedSetup = false;
try {
  // The cases file imports nothing from the app, so it is safe to load before the DB switch.
  const now = new Date((await import('./cases/agent.js')).PINNED_NOW);
  console.log(color('dim', `Eval DB "${EVAL_DB_NAME}" on ${env.db.host}:${env.db.port}, ledger pinned to ${now.toISOString()} (${env.timezone}). Ollama: ${env.ollama.host}`));
  db = await prepareEvalDb({ now });

  for (const suite of suites) {
    for (const model of models(suite)) {
      let cases, fp, runSuite, extra = {};
      if (suite === 'extraction') {
        const m = await import('./lib/extraction.js');
        cases = m.loadExtractionCases().filter(matchesFilter);
        fp = await m.extractionFingerprint(cases);
        runSuite = (onCase) => m.runExtraction({ chat, model, cases, repeat, onCase });
      } else {
        const m = await import('./lib/agent.js');
        const { createOracle } = await import('./lib/oracle.js');
        const { DEFAULT_JUDGE_MODEL } = await import('./lib/judge.js');
        const { localToday } = await import('../src/agent/dates.js');
        const oracle = createOracle(db.ledger, { today: localToday(env.timezone, now), accounts: db.accounts });
        cases = (await m.loadAgentCases()).cases.filter(matchesFilter);
        fp = m.agentFingerprint(cases, now);
        const judgeModel = opts['no-judge'] ? null : (opts['judge-model'] || process.env.EVAL_JUDGE_MODEL || DEFAULT_JUDGE_MODEL);
        if (judgeModel === model) console.log(color('yellow', `  note: the judge is the model under test (${model}); it tends to pass its own answers.`));
        const judge = judgeModel ? { chat, model: judgeModel } : null;
        extra = { judge_model: judgeModel, pinned_now: now.toISOString() };
        runSuite = (onCase) => m.runAgent({ model, cases, oracle, now, judge, repeat, onCase });
      }

      console.log(`\n${color('bold', `=== ${suite} · ${model}`)} ${color('dim', `· ${cases.length} cases${repeat > 1 ? ` × ${repeat}` : ''}`)}`);
      if (!cases.length || !(await loadModel(model))) continue;

      const started = new Date();
      const { cases: results, summary } = await runSuite((c) => printCase(suite, c));
      await unloadModel(model);

      const run = {
        schema: RUN_SCHEMA, suite, model, ...extra,
        started_at: started.toISOString(), duration_ms: Date.now() - started.getTime(),
        repeat, filter: opts.filter ?? null, git: gitInfo(), fingerprint: fp,
        summary, cases: results,
      };
      printSummary(run);
      const file = saveRun(run);
      // Filtered runs are partial: don't treat a missing case as removed, but do report changes.
      regressions += printComparison(run, referenceFor(run, opts.against, file));
      console.log(color('dim', `  saved ${path.relative(process.cwd(), file)}`));
      if (opts['save-baseline']) {
        if (opts.filter) console.log(color('yellow', '  not saved as baseline: --filter runs only part of the suite'));
        else console.log(color('dim', `  baseline ${path.relative(process.cwd(), saveBaseline(run))}`));
      }
    }
  }
} catch (err) {
  failedSetup = true;
  console.error(color('red', `\nEval failed: ${err.message}`));
  if (opts.verbose) console.error(err);
} finally {
  await db?.close();
}

if (regressions) console.log(color('red', `\n${regressions} regression(s).`));
process.exit(failedSetup ? 2 : regressions && !opts['no-fail'] ? 1 : 0);
