import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

/*
 * Saved runs and run-to-run comparison.
 *
 *   evals/runs/<suite>/<timestamp>--<model>.json   every run (git-ignored)
 *   evals/baselines/<suite>--<model>.json          the committed reference run (--save-baseline)
 *
 * A run is compared with the baseline for the same suite and model when there is one, otherwise
 * with the previous run. A case that passed there and fails now is a regression.
 */

const EVALS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const RUNS_DIR = path.join(EVALS_DIR, 'runs');
export const BASELINES_DIR = path.join(EVALS_DIR, 'baselines');
export const RUN_SCHEMA = 1;

export const slug = (model) => model.replace(/[^a-z0-9.]+/gi, '-').replace(/^-|-$/g, '');

/** Short stable hash of anything JSON-serialisable (functions by source). */
export function fingerprint(value) {
  const json = JSON.stringify(value, (_k, v) => (typeof v === 'function' ? v.toString() : v instanceof RegExp ? v.toString() : v));
  return crypto.createHash('sha256').update(json).digest('hex').slice(0, 12);
}

export function gitInfo() {
  const git = (...args) => execFileSync('git', args, { cwd: EVALS_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    return { commit: git('rev-parse', '--short', 'HEAD'), branch: git('rev-parse', '--abbrev-ref', 'HEAD'), dirty: git('status', '--porcelain').length > 0 };
  } catch {
    return null;
  }
}

const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

export function saveRun(run) {
  const dir = path.join(RUNS_DIR, run.suite);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${stamp(new Date(run.started_at))}--${slug(run.model)}.json`);
  fs.writeFileSync(file, JSON.stringify(run, null, 2) + '\n');
  return file;
}

export function saveBaseline(run) {
  fs.mkdirSync(BASELINES_DIR, { recursive: true });
  const file = path.join(BASELINES_DIR, `${run.suite}--${slug(run.model)}.json`);
  fs.writeFileSync(file, JSON.stringify(run, null, 2) + '\n');
  return file;
}

export const loadRun = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** The newest saved run for this suite and model, other than `exclude`. */
export function latestRun(suite, model, exclude) {
  const dir = path.join(RUNS_DIR, suite);
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir)
    .filter((f) => f.endsWith(`--${slug(model)}.json`))
    .map((f) => path.join(dir, f))
    .filter((f) => f !== exclude)
    .sort();
  return files.length ? files.at(-1) : null;
}

export function baselineFile(suite, model) {
  const file = path.join(BASELINES_DIR, `${suite}--${slug(model)}.json`);
  return fs.existsSync(file) ? file : null;
}

/**
 * Pick the run to compare against.
 * @param {'auto'|'baseline'|'last'|string} against  'auto' = baseline if one exists, else the previous run
 */
export function referenceFor(run, against, currentFile) {
  if (against === 'baseline' || against === 'auto') {
    const file = baselineFile(run.suite, run.model);
    if (file || against === 'baseline') return file ? { kind: 'baseline', file } : null;
  }
  if (against === 'last' || against === 'auto') {
    const file = latestRun(run.suite, run.model, currentFile);
    return file ? { kind: 'previous run', file } : null;
  }
  return fs.existsSync(against) ? { kind: 'file', file: against } : null;
}

/**
 * Case-by-case diff of two runs of the same suite.
 * @returns {{ regressed: object[], improved: object[], added: string[], removed: string[], before: object, after: object, changed: string[] }}
 */
export function compareRuns(before, after) {
  const prev = new Map(before.cases.map((c) => [c.id, c]));
  const next = new Map(after.cases.map((c) => [c.id, c]));
  const regressed = [];
  const improved = [];
  for (const [id, c] of next) {
    const p = prev.get(id);
    if (!p) continue;
    if (p.pass && !c.pass) regressed.push({ id, failed: c.failed, was: p.pass_rate, now: c.pass_rate });
    else if (!p.pass && c.pass) improved.push({ id, was: p.pass_rate, now: c.pass_rate });
  }

  // What differs between the two runs, so a change in results can be traced to its cause.
  const changed = [];
  if (before.model !== after.model) changed.push(`model ${before.model} → ${after.model}`);
  if (before.fingerprint?.prompt !== after.fingerprint?.prompt) changed.push('prompt / tools / rules');
  if (before.fingerprint?.cases !== after.fingerprint?.cases) changed.push('test cases');
  if (before.judge_model !== after.judge_model) changed.push(`judge ${before.judge_model ?? 'none'} → ${after.judge_model ?? 'none'}`);

  return {
    regressed,
    improved,
    added: [...next.keys()].filter((id) => !prev.has(id)),
    removed: [...prev.keys()].filter((id) => !next.has(id)),
    before: before.summary,
    after: after.summary,
    changed,
  };
}

// ─── Summaries ────────────────────────────────────────────────────────────────

const pct = (passed, total) => (total ? Math.round((passed / total) * 1000) / 10 : 0);

export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

/** Pass counts overall and per tag. `extra` adds suite-specific counters, e.g. { raw: (c) => c.raw_pass }. */
export function summarize(cases, extra = {}) {
  const byTag = {};
  for (const c of cases) {
    for (const tag of c.tags || []) {
      byTag[tag] ||= { passed: 0, total: 0 };
      byTag[tag].total += 1;
      if (c.pass) byTag[tag].passed += 1;
    }
  }
  const passed = cases.filter((c) => c.pass).length;
  const ms = cases.map((c) => c.ms).filter(Number.isFinite);
  const summary = {
    total: cases.length,
    passed,
    accuracy: pct(passed, cases.length),
    median_ms: percentile(ms, 50),
    p90_ms: percentile(ms, 90),
    by_tag: Object.fromEntries(Object.entries(byTag).sort().map(([t, v]) => [t, { ...v, accuracy: pct(v.passed, v.total) }])),
  };
  for (const [name, fn] of Object.entries(extra)) {
    const n = cases.filter(fn).length;
    summary[`${name}_passed`] = n;
    summary[`${name}_accuracy`] = pct(n, cases.length);
  }
  return summary;
}
