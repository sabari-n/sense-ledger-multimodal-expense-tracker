import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { env } from '../../src/config/env.js';
import { askLedger } from '../../src/agent/agent.service.js';
import { buildSystemPrompt } from '../../src/agent/prompt.js';
import { TOOL_DEFINITIONS, runTool, createToolContext } from '../../src/agent/tools/index.js';
import { resolveExpectations, checkAgentAnswer } from './checks.js';
import { judgeAnswer } from './judge.js';
import { fingerprint, summarize } from './runs.js';

/*
 * Agent suite: questions to the real agent loop (askLedger) and the real tools, on the pinned
 * eval ledger, with "today" fixed so period questions always mean the same dates.
 *
 * A case passes when every deterministic check passes (outcome, tools, ₹ figures, mentions) and,
 * if the judge is on, the judge doesn't fail the answer. The judge only runs when the checks
 * pass: an answer with the wrong figures fails regardless of how it reads.
 */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
const CASES_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../cases/agent.js');

export async function loadAgentCases() {
  const { cases, PINNED_NOW } = await import(pathToFileURL(CASES_FILE).href);
  const ids = new Set();
  for (const c of cases) {
    if (!c.id || ids.has(c.id)) throw new Error(`agent case id missing or duplicated: ${c.id}`);
    ids.add(c.id);
    if (!c.question || !c.expect?.outcome) throw new Error(`agent case ${c.id}: question and expect.outcome are required`);
  }
  return { cases, now: new Date(PINNED_NOW) };
}

function agentFiles(dir = path.join(SRC, 'agent')) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? agentFiles(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []).sort();
}

export function agentFingerprint(cases, now) {
  return {
    prompt: fingerprint({
      system: buildSystemPrompt(now),
      tools: TOOL_DEFINITIONS,
      files: agentFiles().map((f) => fs.readFileSync(f, 'utf8')),
    }),
    cases: fingerprint(cases),
  };
}

async function askOnce(c, now) {
  const ctx = createToolContext({ now });
  const started = Date.now();
  try {
    const r = await askLedger(
      { question: c.question, history: c.history || [], channel: 'eval' },
      { now, runTool: (name, args) => runTool(name, args, ctx) },
    );
    return { ...r, ms: Date.now() - started };
  } catch (err) {
    return { error: `${err.code || 'ERROR'}: ${err.message}`, answer: '', outcome: 'error', steps: [], ms: Date.now() - started };
  }
}

/**
 * @param {{ model: string, cases: object[], oracle: object, now: Date, judge: { chat: Function, model: string } | null, repeat: number, onCase?: Function }} p
 */
export async function runAgent({ model, cases, oracle, now, judge, repeat = 1, onCase }) {
  env.agent.model = model; // askLedger reads the model from env on every call
  const out = [];
  for (const c of cases) {
    const exp = resolveExpectations(c.expect, oracle);
    const attempts = [];
    for (let i = 0; i < repeat; i++) {
      const r = await askOnce(c, now);
      const checks = r.error ? [{ name: 'error', ok: false, detail: r.error }] : checkAgentAnswer(exp, r);
      const checksPass = checks.every((x) => x.ok);
      const verdict = judge && checksPass
        ? await judgeAnswer(judge, { question: c.question, history: c.history, answer: r.answer, expectOutcome: exp.outcome, facts: exp.amounts, mentions: exp.mentions,
            lookups: (r.steps || []).filter((s) => s.ok).map((s) => ({ tool: s.tool, arguments: s.arguments, result: s.result })), notes: c.judge_notes })
        : null;
      const failed = [...checks.filter((x) => !x.ok).map((x) => x.name), ...(verdict?.verdict === 'fail' ? ['judge'] : [])];
      attempts.push({ r, checks, checksPass, verdict, failed, pass: failed.length === 0 });
    }

    const passes = attempts.filter((a) => a.pass).length;
    const shown = attempts.find((a) => !a.pass) || attempts.at(-1);
    const record = {
      id: c.id,
      tags: c.tags || [],
      question: c.question,
      ...(c.history?.length ? { history: c.history } : {}),
      pass: passes / repeat > 0.5,
      pass_rate: passes / repeat,
      checks_pass: attempts.filter((a) => a.checksPass).length / repeat > 0.5,
      failed: [...new Set(attempts.flatMap((a) => a.failed))],
      ms: shown.r.ms,
      answer: shown.r.answer,
      outcome: shown.r.outcome,
      llm_calls: shown.r.llm_calls ?? null,
      steps: (shown.r.steps || []).map((s) => ({ tool: s.tool, arguments: s.arguments, ok: s.ok, ...(s.ok ? {} : { error: s.error }) })),
      checks: shown.checks.filter((x) => !x.ok),
      expected: { outcome: exp.outcome, tools: exp.tools, amounts: exp.amounts, mentions: exp.mentions.map(String) },
      judge: shown.verdict,
    };
    out.push(record);
    onCase?.(record);
  }
  return {
    cases: out,
    summary: summarize(out, {
      checks: (c) => c.checks_pass,
      judge_errors: (c) => c.judge?.verdict === 'error',
    }),
  };
}
