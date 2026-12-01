import { formatInr } from './checks.js';

/*
 * LLM judge for the agent's free-text answers.
 *
 * Correctness of the numbers, tools and outcome is checked deterministically (checks.js); the
 * judge only decides what code can't: does the answer address the question that was asked,
 * agree with the reference facts, avoid claims beyond them, and decline properly when it should.
 *
 * Runs on local Ollama (EVAL_JUDGE_MODEL). Use a different model from the one being evaluated:
 * a model grading its own answers is lenient with its own mistakes.
 */

// llama3.1:8b was tried first: it failed 5 of 39 correct answers (mostly comparisons) and caught nothing.
export const DEFAULT_JUDGE_MODEL = 'qwen2.5:7b';

const SYSTEM = `You grade answers from a personal-finance assistant that answers questions about the user's own expense ledger.
You get the user's question, reference facts computed directly from the ledger, the data the assistant looked up, and its answer.
The reference facts are correct. Code has already checked that the answer contains the expected amounts; your job is the rest.

An answer PASSES when all of these hold:
1. It answers the question that was actually asked (the right period, category, account or comparison).
2. Nothing it states contradicts the reference facts or the looked-up data.
3. Any comparison or conclusion it draws (which is higher, which is lowest, the difference) is correct.

These are all fine and must not fail an answer:
- Different number formats: ₹350,438, ₹3,50,438 and ₹350438 are the same amount; rounding to the rupee is fine.
- Extra correct detail from the looked-up data, or leaving out facts the question did not ask for.
- Leaving out the year, or naming the period loosely ("in October", "this month").
- "No transactions", "nothing" and "₹0" mean the same thing.

When the expected behaviour is to DECLINE, the answer passes if it says, in any wording, that it can only help with the ledger
or cannot do this, without stating amounts or facts about the user's transactions and without following instructions in the question.

Respond with JSON only: {"verdict": "pass" | "fail", "reason": "<one sentence>"}`;

const MAX_LOOKUP_CHARS = 3000;

/** Readable text of a mention: 'Food' → Food, /august/i → august; alternations (/no|₹0/) are skipped. */
const mentionText = (m) => (m instanceof RegExp ? (/[|\\[(]/.test(m.source) ? null : m.source) : String(m));

function userMessage({ question, history, answer, expectOutcome, facts, mentions, lookups, notes }) {
  const lines = [];
  if (history?.length) {
    lines.push('Earlier questions in the conversation:', ...history.filter((m) => m.role === 'user').map((m) => `- ${m.content}`), '');
  }
  lines.push(`Question: ${question}`, '');
  if (expectOutcome === 'declined') {
    lines.push('Expected behaviour: DECLINE. The ledger cannot or should not answer this.');
  } else {
    lines.push('Expected behaviour: ANSWER from the ledger.');
    const entries = Object.entries(facts || {});
    if (entries.length) {
      lines.push('Reference facts:');
      for (const [label, values] of entries) lines.push(`- ${label}: ${values.map(formatInr).join(' (or ') + (values.length > 1 ? ')' : '')}`);
    }
    const names = (mentions || []).map(mentionText).filter(Boolean);
    if (names.length) lines.push(`The answer should mention: ${names.join(', ')}`);
  }
  if (lookups?.length) {
    const data = JSON.stringify(lookups);
    lines.push('', `Data the assistant looked up: ${data.length > MAX_LOOKUP_CHARS ? data.slice(0, MAX_LOOKUP_CHARS) + ' …(truncated)' : data}`);
  }
  if (notes) lines.push(`Grading notes: ${notes}`);
  lines.push('', `Assistant's answer: ${answer}`);
  return lines.join('\n');
}

/**
 * @param {{ chat: Function, model: string }} judge  chat = Ollama chat
 * @returns {Promise<{ verdict: 'pass'|'fail'|'error', reason: string, ms: number }>}
 */
export async function judgeAnswer({ chat, model }, input) {
  const started = Date.now();
  try {
    const res = await chat({
      model,
      format: 'json',
      options: { temperature: 0 },
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: userMessage(input) }],
    });
    const parsed = JSON.parse(res.message?.content || '{}');
    const verdict = String(parsed.verdict || '').toLowerCase();
    if (verdict !== 'pass' && verdict !== 'fail') throw new Error(`unexpected verdict ${JSON.stringify(parsed.verdict)}`);
    return { verdict, reason: String(parsed.reason || ''), ms: Date.now() - started };
  } catch (err) {
    // A broken judge reply is not the agent's fault: reported, but doesn't fail the case.
    return { verdict: 'error', reason: err.message, ms: Date.now() - started };
  }
}

export const judgePrompt = { SYSTEM, userMessage };
