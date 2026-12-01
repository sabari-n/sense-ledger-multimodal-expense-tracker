# Eval suite

Repeatable evals for SenseLedger's two LLM features. Each run is saved and compared with the previous run or a committed baseline. The output lists what improved and what regressed, and the command exits non-zero on a regression.

| Suite | What it runs | Cases | Pass means |
|---|---|---|---|
| `extraction` | The app's real extraction prompt and post-processing rules (`normalizeExtracted`), one Ollama call per case | 126: every category, accounts and aliases, transfers, income, receipts (OCR text), spoken amounts, Hinglish, typos, non-transactions | Every expected field matches after the app's rules (**final**). The model's own JSON is scored too (**raw**). |
| `agent` | The real agent loop (`askLedger`) and tools on a pinned ledger | 47: totals, comparisons, rankings, balances, follow-ups, empty results, declines, prompt injection | Deterministic checks pass (outcome, tools, every expected ₹ figure, mentions), and the LLM judge doesn't fail the answer |

## Run it

You need Postgres (`docker compose up -d postgres`) and Ollama on the host, as for `npm run ask`. Settings come from the same `.env`.

```bash
cd server
npm run eval                                   # both suites, models from .env
npm run eval -- extraction --model gemma3:4b,llama3.2:1b
npm run eval -- agent --model llama3.1:8b
npm run eval -- agent --filter balance -v      # only cases whose id or tag matches; print every answer
npm run eval -- --repeat 3                     # each case 3×; passes on a majority (for noisy models)
npm run eval -- --save-baseline                # make this run the reference for its suite + model
npm run eval -- compare runs/agent/A.json runs/agent/B.json
```

Output:

```
=== agent · qwen2.5:7b · 47 cases
  ✓ food-named-month                    2.1s  answered   judge:pass
  ✗ compare-food-months                 5.3s  answered   amount: Difference
      Q: How much did I spend on food in October compared with September?
      → sum_transactions({"month":"2026-10","category":"Food"})
      → sum_transactions({"month":"2026-09","category":"Food"})
      A: You spent ₹21,795 on food in October and ₹13,675 in September.
      · amount: Difference: expected ₹8,120, answer states ₹21,795, ₹13,675
  ...
  44/47 passed (93.6%) · checks 45/47 · judge errors 0 · median 2.4s · p90 6.1s

  vs baseline agent--qwen2.5-7b.json (a1b2c3d): 45/47 → 44/47 (-2.1 pts)
  changed since then: prompt / tools / rules
    ▼ regressed  compare-food-months: amount: Difference
  by tag:
    compare              4/4 → 3/4
```

| Exit code | Meaning |
|---|---|
| 0 | No regressions |
| 1 | A case that passed in the reference run fails now (`--no-fail` turns this off) |
| 2 | Setup error: database, Ollama, or a broken case file |

## Comparing runs and catching regressions

- Every run is saved to `runs/<suite>/<timestamp>--<model>.json`. This folder is git-ignored. A run records each case's result and answer, plus the model, judge, git commit and fingerprints.
- **Reference run.** A run is compared with `baselines/<suite>--<model>.json` if one exists, otherwise with the previous run for the same suite and model. `--against last|baseline|<file>` overrides this.
- **Fingerprints.** The `prompt` fingerprint hashes everything that shapes model behaviour:
  - extraction: system prompt, prompt template, heuristics and config
  - agent: system prompt, tool definitions and every file under `src/agent`

  The `cases` fingerprint hashes the test cases. The comparison shows which of these changed, for example "changed since then: prompt / tools / rules", so a change in results can be traced back to its cause.
- **Before a prompt, rules or model change:** run the suite and commit the baseline (`--save-baseline`). After the change, run `npm run eval` again. Any ▼ regressed case makes it exit 1.

LLM output varies between runs. The extraction suite calls the model exactly as the app does, with no fixed temperature, so a borderline case can flip. Use `--repeat 3` before trusting a single flip. A case that passed in only some of its repeats shows its pass rate.

## How the agent suite gets ground truth

- **Isolated database.** The runner creates `expense_eval` (`EVAL_DB_NAME`, which must end in `_eval`) in the same Postgres and applies the app's migrations. On every run it **wipes and reloads** that database with the default accounts and categories and the deterministic sample ledger (`src/db/seed-sample.js`). Your real data in `DB_NAME` is never read or written. The runner checks it is connected to the eval database before resetting anything.
- **Pinned "today".** `PINNED_NOW` in `cases/agent.js` is 2026-11-24. "Last month" is therefore always October 2026, and the ledger covers 2026-06 to 2026-11.
- **An independent oracle.** Expected figures come from `lib/oracle.js`, which works them out in plain JS from the ledger rows, not through the tools or their SQL. A bug in a tool's dates, filters or balance logic therefore fails a case instead of being copied into the expected value. Figures in the cases are functions of the oracle and are never typed in by hand.
- **The LLM judge** (`lib/judge.js`) runs on local Ollama, only after the deterministic checks pass. It decides what code can't: whether the answer addresses the question asked, agrees with the reference facts, makes no extra claims, and declines properly when it should.
  - The model is `EVAL_JUDGE_MODEL`, default `qwen2.5:7b`. `llama3.1:8b` was tried first and failed correct comparisons, so it is not the default. When the judge is also the model under test, the runner warns that it may go easy on its own answers. A larger judge would be better if you have the memory for one.
  - `--no-judge` turns it off.
  - A reply from the judge that can't be parsed counts as `error` and is not held against the agent.

## Adding cases

**Extraction** (`cases/extraction.json`, one case per line):

```json
{"id": "transport-fuel-upi", "text": "filled petrol for 800 using upi", "tags": ["category", "account"],
 "expect": {"amount": 800, "type": "expense", "category": "Transport", "account": "UPI"}}
```

- `type` is `expense`, `income` or `transfer`.
- `"amount": null` means the message should not be recorded.
- Fields you leave out aren't checked. You can also check `subcategory` and `to_account`.
- For long OCR output, use `"textFile": "fixtures/x.txt"` instead of `text`. Replace personal details with placeholders.
- Label the **correct** answer, not what the current rules produce. A case that fails today is the point of having it.

**Agent** (`cases/agent.js`):

```js
{
  id: 'food-named-month', tags: ['sum', 'category', 'named-month'],
  question: 'How much did I spend on food in October?',
  expect: {
    outcome: 'answered',                // answered | declined | ungrounded | step_limit
    tools: ['sum_transactions'],        // [] = must not call tools
    amounts: (o) => ({ 'Food, October 2026': o.total({ category: 'Food', month: '2026-10' }) }),
    mentions: [/october/i],             // optional
  },
  judge_notes: 'optional guidance for the judge',
}
```

- Oracle helpers:
  - `total(filter)`, `count(filter)`, `groups(by, filter)`, `list(filter, { sort, limit })`
  - `balance(account)`, `balances()`, `netBalance()`

  A filter takes `type` (default `expense`), `category`, `subcategory`, `account`, and one period: `month`, `year`, or `from` with an optional `to`.
- When a question can be read two ways, give an amount as an array of acceptable values.
- Keep `cases/agent.js` free of app imports: it is loaded before the switch to the eval database.

`npm test` checks that every case is well-formed and resolves against the oracle, without calling a model.

## Files

| Path | |
|---|---|
| `run.js` | CLI: setup, run, report, compare |
| `cases/` | Extraction and agent cases, OCR fixtures |
| `lib/eval-db.js` | Creates, migrates, resets and seeds the eval database |
| `lib/extraction.js`, `lib/agent.js` | Suite runners |
| `lib/checks.js` | Deterministic scoring (pure, unit-tested) |
| `lib/oracle.js` | Expected answers from the ledger rows |
| `lib/judge.js` | LLM judge |
| `lib/runs.js` | Saving, fingerprints, run-to-run comparison |
| `baselines/` | Committed reference runs |
| `benchmark-2026-11-22.md` | Results from the earlier 13-case model benchmark, which this suite replaces |
