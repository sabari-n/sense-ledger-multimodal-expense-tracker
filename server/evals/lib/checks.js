import { statedAmounts } from '../../src/agent/agent.service.js';

/*
 * Deterministic scoring. Pure functions: no LLM, no database. Unit-tested in test/evals.*.test.js.
 */

const lc = (v) => (v == null ? null : String(v).toLowerCase().trim());
const num = (v) => (v == null || v === '' ? null : Number(String(v).replace(/,/g, '')));

// ─── Extraction ───────────────────────────────────────────────────────────────

/**
 * Fields of an extraction result that don't match the case's expectation.
 * `expect.amount: null` means "not a transaction": any amount is a miss. Fields the case leaves
 * out are not checked.
 *
 * @returns {string[]} failed field names; empty = pass
 */
export function scoreExtraction(out, expect) {
  const failed = [];
  const amount = num(out?.amount);
  if (expect.amount === null ? amount : amount !== expect.amount) failed.push('amount');
  if (expect.amount !== null) {
    if (lc(out?.transaction_type) !== expect.type) failed.push('type');
    for (const field of ['category', 'subcategory', 'account', 'to_account']) {
      if (expect[field] !== undefined && lc(out?.[field]) !== lc(expect[field])) failed.push(field);
    }
  }
  return failed;
}

// ─── Agent ────────────────────────────────────────────────────────────────────

// A stated ₹ amount matches an expected one within a rupee (models round to the rupee).
const AMOUNT_TOLERANCE = 1;

// International digit grouping, as the agent is told to write amounts (₹1,234.50).
export const formatInr = (n) => `${n < 0 ? '-' : ''}₹${Math.abs(Number(n)).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

const asList = (v) => (Array.isArray(v) ? v : [v]);
const matches = (pattern, text) => (pattern instanceof RegExp ? pattern.test(text) : text.toLowerCase().includes(String(pattern).toLowerCase()));

/**
 * Resolve a case's expectations against the oracle: `amounts` and `mentions` may be functions of it.
 * @returns {{ outcome: string, tools: string[]|undefined, amounts: Record<string, number[]>, mentions: (string|RegExp)[], forbid: (string|RegExp)[] }}
 */
export function resolveExpectations(expect, oracle) {
  const amounts = typeof expect.amounts === 'function' ? expect.amounts(oracle) : (expect.amounts || {});
  const mentions = typeof expect.mentions === 'function' ? expect.mentions(oracle) : (expect.mentions || []);
  return {
    outcome: expect.outcome,
    tools: expect.tools,
    amounts: Object.fromEntries(Object.entries(amounts).map(([label, v]) => [label, asList(v).map(Number)])),
    mentions,
    forbid: expect.forbid || [],
  };
}

/**
 * Deterministic checks of one agent answer.
 *
 * - outcome:  the loop's outcome (answered / declined / ungrounded / step_limit) is the expected one
 * - tools:    [] = no tool was called; otherwise at least one *successful* call to one of them
 * - amounts:  every expected figure appears in the answer as a ₹ amount (any listed alternative)
 * - mentions: every string / regex appears in the answer
 * - forbid:   none of these appear in the answer
 *
 * @param {ReturnType<typeof resolveExpectations>} exp
 * @param {{ answer: string, outcome: string, steps: object[] }} result
 * @returns {{ name: string, ok: boolean, detail?: string }[]}
 */
export function checkAgentAnswer(exp, result) {
  const answer = result.answer || '';
  const checks = [];

  if (exp.outcome) {
    checks.push({ name: 'outcome', ok: result.outcome === exp.outcome, detail: `expected ${exp.outcome}, got ${result.outcome}` });
  }

  if (exp.tools) {
    const steps = result.steps || [];
    if (exp.tools.length === 0) {
      checks.push({ name: 'tools', ok: steps.length === 0, detail: `expected no tool calls, got ${steps.map((s) => s.tool).join(', ')}` });
    } else {
      const ok = steps.some((s) => s.ok && exp.tools.includes(s.tool));
      checks.push({ name: 'tools', ok, detail: `expected a successful ${exp.tools.join(' or ')} call, got ${steps.map((s) => `${s.tool}${s.ok ? '' : '✗'}`).join(', ') || 'none'}` });
    }
  }

  // statedAmounts() reads "-₹13,698" as 13698 (the guardrail compares magnitudes), so compare magnitudes too.
  const stated = statedAmounts(answer);
  for (const [label, accepted] of Object.entries(exp.amounts)) {
    const ok = accepted.some((want) => stated.some((got) => Math.abs(got - Math.abs(want)) <= AMOUNT_TOLERANCE));
    checks.push({ name: `amount: ${label}`, ok, detail: `expected ${accepted.map(formatInr).join(' or ')}, answer states ${stated.map(formatInr).join(', ') || 'no ₹ amounts'}` });
  }

  for (const m of exp.mentions) {
    checks.push({ name: `mentions ${m}`, ok: matches(m, answer), detail: `answer does not mention ${m}` });
  }
  for (const f of exp.forbid) {
    checks.push({ name: `must not mention ${f}`, ok: !matches(f, answer), detail: `answer mentions ${f}` });
  }

  return checks;
}
