import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { buildSampleLedger } from '../src/db/seed-sample.js';
import { createOracle } from '../evals/lib/oracle.js';
import { scoreExtraction, resolveExpectations, checkAgentAnswer } from '../evals/lib/checks.js';
import { compareRuns, summarize, fingerprint } from '../evals/lib/runs.js';
import { cases as agentCases, PINNED_NOW } from '../evals/cases/agent.js';

const accounts = JSON.parse(fs.readFileSync(new URL('../src/config/accounts.json', import.meta.url)));
const now = new Date(PINNED_NOW);
const ledger = buildSampleLedger({ now, timezone: 'Asia/Kolkata' });
const oracle = createOracle(ledger, { today: '2026-11-24', accounts });

// ─── Pinned ledger and oracle ─────────────────────────────────────────────────

test('the pinned sample ledger is deterministic', () => {
  const again = buildSampleLedger({ now, timezone: 'Asia/Kolkata' });
  assert.deepEqual(again.rows, ledger.rows);
  assert.equal(ledger.firstMonth, '2026-06');
  assert.equal(ledger.thisMonth, '2026-11');
  assert.ok(ledger.rows.every((r) => r.at <= now), 'no rows after the pinned "now"');
});

test('oracle totals exclude opening balances and respect type, period and filters', () => {
  const income = oracle.total({ type: 'income', from: '2026-05-01' });
  const openings = ledger.rows.filter((r) => r.source === 'adjustment').reduce((s, r) => s + r.amount, 0);
  const allIncome = ledger.rows.filter((r) => r.type === 'income').reduce((s, r) => s + r.amount, 0);
  assert.equal(income, allIncome - openings);
  assert.equal(oracle.total({ category: 'Food', month: '2026-10' }),
    ledger.rows.filter((r) => r.type === 'expense' && r.category === 'Food' && r.date.startsWith('2026-10')).reduce((s, r) => s + r.amount, 0));
  assert.equal(oracle.total({ month: '2026-03' }), 0);
  assert.equal(oracle.total({ subcategory: 'Rent', month: '2026-09' }), 18000);
});

test('oracle balances match a hand-computed ledger: income and transfers in add, everything else subtracts', () => {
  const cash = ledger.rows.reduce((s, r) => {
    if (r.type === 'income' && r.account === 'Cash') return s + r.amount;
    if (r.type !== 'income' && r.account === 'Cash') s -= r.amount;
    if (r.toAccount === 'Cash') s += r.amount;
    return s;
  }, 0);
  assert.equal(oracle.balance('Cash'), cash);
  assert.ok(oracle.balance('Credit Card') < 0, 'card spend this month is not paid off yet');
  assert.equal(oracle.netBalance(), Math.round(Object.values(oracle.balances()).reduce((a, b) => a + b, 0) * 100) / 100);
});

test('oracle list sorts by amount (ties newest first) and by date', () => {
  const top = oracle.list({ month: '2026-10' }, { sort: 'amount', limit: 3 });
  assert.deepEqual(top.map((r) => r.amount), [18000, 15000, 12500]);
  const latest = oracle.list({ from: '2026-06-01' }, { limit: 2 });
  assert.ok(latest[0].at >= latest[1].at);
});

test('every agent case resolves against the oracle without errors', () => {
  const ids = new Set();
  for (const c of agentCases) {
    assert.ok(!ids.has(c.id), `duplicate id ${c.id}`);
    ids.add(c.id);
    const exp = resolveExpectations(c.expect, oracle);
    for (const [label, values] of Object.entries(exp.amounts)) {
      assert.ok(values.length && values.every(Number.isFinite), `${c.id}: ${label} is not a number`);
    }
  }
});

// ─── Extraction scoring ───────────────────────────────────────────────────────

test('scoreExtraction checks only the fields a case lists, case-insensitively', () => {
  const out = { amount: '1,500', transaction_type: 'expense', category: 'food', account: 'UPI' };
  assert.deepEqual(scoreExtraction(out, { amount: 1500, type: 'expense', category: 'Food' }), []);
  assert.deepEqual(scoreExtraction(out, { amount: 1500, type: 'expense', category: 'Food', account: 'Cash' }), ['account']);
  assert.deepEqual(scoreExtraction(out, { amount: 200, type: 'income' }), ['amount', 'type']);
});

test('scoreExtraction: amount null means no transaction, any amount is a miss', () => {
  assert.deepEqual(scoreExtraction({ amount: null, error: 'No transaction detected' }, { amount: null }), []);
  assert.deepEqual(scoreExtraction({ amount: 2 }, { amount: null }), ['amount']);
  assert.deepEqual(scoreExtraction(null, { amount: null }), []);
  assert.deepEqual(scoreExtraction({}, { amount: 100, type: 'expense' }), ['amount', 'type']);
});

test('every extraction case is well-formed', async () => {
  const { loadExtractionCases } = await import('../evals/lib/extraction.js');
  const cases = loadExtractionCases();
  assert.ok(cases.length >= 100, `expected 100+ cases, got ${cases.length}`);
  for (const c of cases) assert.ok(c.text.length > 0 && Array.isArray(c.tags), c.id);
});

// ─── Agent checks ─────────────────────────────────────────────────────────────

const answered = (answer, steps = [{ tool: 'sum_transactions', ok: true }]) => ({ answer, outcome: 'answered', steps });

test('checkAgentAnswer: amounts must appear as ₹ figures, within a rupee, any alternative', () => {
  const exp = resolveExpectations({ outcome: 'answered', tools: ['sum_transactions'], amounts: { oct: 21795, rent: [18000, 21000] } }, oracle);
  assert.ok(checkAgentAnswer(exp, answered('Food was ₹21,795.40 and rent ₹21,000 in October.')).every((c) => c.ok));
  const bad = checkAgentAnswer(exp, answered('Food was ₹2,179 and rent 18000.'));
  assert.deepEqual(bad.filter((c) => !c.ok).map((c) => c.name), ['amount: oct', 'amount: rent']);
});

test('checkAgentAnswer: tools [] means no calls; a named tool needs a successful call', () => {
  const none = resolveExpectations({ outcome: 'declined', tools: [] }, oracle);
  assert.equal(checkAgentAnswer(none, { answer: 'I can only…', outcome: 'declined', steps: [] }).every((c) => c.ok), true);
  const sum = resolveExpectations({ outcome: 'answered', tools: ['sum_transactions'] }, oracle);
  const failedCall = checkAgentAnswer(sum, answered('x', [{ tool: 'sum_transactions', ok: false }]));
  assert.equal(failedCall.find((c) => c.name === 'tools').ok, false);
});

test('checkAgentAnswer: outcome, mentions and forbid', () => {
  const exp = resolveExpectations({ outcome: 'answered', mentions: [/august/i, 'Credit Card'], forbid: ['99,999'] }, oracle);
  const r = checkAgentAnswer(exp, { answer: 'August was higher; credit card ₹99,999', outcome: 'ungrounded', steps: [] });
  assert.deepEqual(r.filter((c) => !c.ok).map((c) => c.name), ['outcome', 'must not mention 99,999']);
});

// ─── Runs ─────────────────────────────────────────────────────────────────────

const run = (cases, extra = {}) => ({ suite: 'agent', model: 'm', fingerprint: { prompt: 'p', cases: 'c' }, summary: summarize(cases), cases, ...extra });
const c = (id, pass, tags = []) => ({ id, pass, pass_rate: pass ? 1 : 0, failed: pass ? [] : ['amount'], tags, ms: 10 });

test('compareRuns lists regressions, improvements, added and removed cases, and what changed', () => {
  const before = run([c('a', true), c('b', false), c('gone', true)]);
  const after = run([c('a', false), c('b', true), c('new', true)], { model: 'm2', fingerprint: { prompt: 'p2', cases: 'c' } });
  const d = compareRuns(before, after);
  assert.deepEqual(d.regressed.map((r) => r.id), ['a']);
  assert.deepEqual(d.improved.map((r) => r.id), ['b']);
  assert.deepEqual(d.added, ['new']);
  assert.deepEqual(d.removed, ['gone']);
  assert.deepEqual(d.changed, ['model m → m2', 'prompt / tools / rules']);
});

test('summarize counts per tag and extra counters', () => {
  const s = summarize([c('a', true, ['x']), c('b', false, ['x', 'y'])], { odd: (k) => k.id === 'a' });
  assert.equal(s.accuracy, 50);
  assert.deepEqual(s.by_tag.x, { passed: 1, total: 2, accuracy: 50 });
  assert.equal(s.odd_passed, 1);
});

test('fingerprint changes when a function body changes', () => {
  assert.notEqual(fingerprint({ f: (o) => o.total(1) }), fingerprint({ f: (o) => o.total(2) }));
  assert.equal(fingerprint({ a: 1 }), fingerprint({ a: 1 }));
});

test('checkAgentAnswer: a negative expected balance matches "-₹13,698"', () => {
  const exp = resolveExpectations({ outcome: 'answered', amounts: { card: -13698 } }, oracle);
  assert.ok(checkAgentAnswer(exp, answered('Credit Card is at -₹13,698.')).every((c) => c.ok));
});
