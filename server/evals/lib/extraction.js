import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { EXPENSE_PROMPT } from '../../src/utils/constants.js';
import { EXTRACTION_SYSTEM_PROMPT, normalizeExtracted } from '../../src/services/llm.service.js';
import { scoreExtraction } from './checks.js';
import { fingerprint, summarize } from './runs.js';

/*
 * Extraction suite: the app's real prompt and post-processing rules, one Ollama call per case.
 *
 * Each case is scored twice:
 *   raw   — the model's JSON on its own
 *   final — after normalizeExtracted(), i.e. what the app saves. A case passes on final.
 *
 * Sent exactly like llm.service.js#extractWithLLM (same system prompt, format: 'json', no
 * temperature), so results reflect the app's behaviour, including its non-determinism.
 */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
const CASES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../cases');

// Everything that changes what the model sees or how its answer is post-processed.
const PROMPT_FILES = ['services/llm.service.js', 'utils/constants.js', 'utils/heuristics.js', 'config/heuristics.json', 'config/categories.json', 'config/accounts.json'];

export function loadExtractionCases() {
  const cases = JSON.parse(fs.readFileSync(path.join(CASES_DIR, 'extraction.json'), 'utf8'));
  const ids = new Set();
  for (const c of cases) {
    if (!c.id || ids.has(c.id)) throw new Error(`extraction case id missing or duplicated: ${c.id}`);
    ids.add(c.id);
    if (!c.expect || !('amount' in c.expect)) throw new Error(`extraction case ${c.id}: expect.amount is required (null = not a transaction)`);
    if (c.expect.amount !== null && !['expense', 'income', 'transfer'].includes(c.expect.type)) {
      throw new Error(`extraction case ${c.id}: expect.type must be expense, income or transfer`);
    }
    if (c.textFile) c.text = fs.readFileSync(path.join(CASES_DIR, c.textFile), 'utf8');
    if (!c.text) throw new Error(`extraction case ${c.id}: text or textFile is required`);
  }
  return cases;
}

export async function extractionFingerprint(cases) {
  return {
    prompt: fingerprint({
      system: EXTRACTION_SYSTEM_PROMPT,
      template: await EXPENSE_PROMPT('<<TEXT>>'),
      files: PROMPT_FILES.map((f) => fs.readFileSync(path.join(SRC, f), 'utf8')),
    }),
    cases: fingerprint(cases),
  };
}

async function extractOnce(chat, model, text) {
  const started = Date.now();
  const res = await chat({
    model,
    format: 'json',
    messages: [{ role: 'system', content: EXTRACTION_SYSTEM_PROMPT }, { role: 'user', content: await EXPENSE_PROMPT(text) }],
  });
  const ms = Date.now() - started;
  let raw = null;
  try { raw = JSON.parse(res.message.content); } catch { /* invalid JSON scores as a miss */ }
  return { ms, raw, final: raw ? normalizeExtracted(structuredClone(raw), text) : {} };
}

const brief = (o) => o && `${o.amount ?? '-'} ${o.transaction_type ?? '-'} ${o.category ?? '-'} ${o.account ?? '-'}${o.to_account ? ' → ' + o.to_account : ''}`;

/**
 * @param {{ chat: Function, model: string, cases: object[], repeat: number, onCase?: (c: object) => void }} p
 * @returns {Promise<{ cases: object[], summary: object }>}
 */
export async function runExtraction({ chat, model, cases, repeat = 1, onCase }) {
  const out = [];
  for (const c of cases) {
    const attempts = [];
    for (let i = 0; i < repeat; i++) {
      try {
        const r = await extractOnce(chat, model, c.text);
        attempts.push({ ...r, rawFailed: scoreExtraction(r.raw, c.expect), finalFailed: scoreExtraction(r.final, c.expect) });
      } catch (err) {
        attempts.push({ ms: null, error: err.message, rawFailed: ['error'], finalFailed: ['error'] });
      }
    }
    const passes = attempts.filter((a) => a.finalFailed.length === 0).length;
    const rawPasses = attempts.filter((a) => a.rawFailed.length === 0).length;
    const shown = attempts.find((a) => a.finalFailed.length) || attempts.at(-1);
    const record = {
      id: c.id,
      tags: c.tags || [],
      pass: passes / repeat > 0.5,
      pass_rate: passes / repeat,
      raw_pass: rawPasses / repeat > 0.5,
      failed: [...new Set(attempts.flatMap((a) => a.finalFailed))],
      raw_failed: [...new Set(attempts.flatMap((a) => a.rawFailed))],
      ms: shown.ms,
      expect: c.expect,
      raw: shown.raw ?? null,
      final: shown.final ?? null,
      ...(shown.error ? { error: shown.error } : {}),
      brief: { raw: brief(shown.raw), final: brief(shown.final) },
    };
    out.push(record);
    onCase?.(record);
  }
  return { cases: out, summary: summarize(out, { raw: (c) => c.raw_pass }) };
}
