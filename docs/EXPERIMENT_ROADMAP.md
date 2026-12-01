# SenseLedger Experiment Roadmap

The experiments planned for SenseLedger. Each one tests an idea as a real feature of this app, with a hypothesis, a way to measure it, and a clear result that decides whether it stays.

## Where things stand

SenseLedger already covers:

- Prompting, with taxonomy injection and guardrails against made-up amounts
- Local LLM inference with Ollama
- Speech-to-text (Whisper) and receipt OCR (PaddleOCR)
- An event-driven pipeline on Kafka
- A benchmark comparing models on extraction accuracy

## The experiments

Each experiment builds on the one before.

| # | Experiment | Area | Status |
|---|---|---|---|
| 1 | Ask your ledger | Tool calling and agents | Done |
| 2 | Eval suite | Evals | In progress |
| 3 | Fine-tuned 1B model | Fine-tuning | Planned |
| 4 | Search over receipts | RAG | Planned |
| 5 | LLM tracing | Observability | Planned |

---

### 1. Tool calling and an agent: "ask your ledger"

**Hypothesis:** an LLM with validated tools can answer spending and balance questions correctly from the database, without writing raw SQL.

**Setup:** users ask questions in Telegram or the web UI, such as:

- *"How much did I spend on food in October compared with September?"*
- *"Which account is running low?"*

The LLM gets tools such as `query_expenses(category, date_range)` and `get_balances()`. It decides which to call and answers from the results.

**Measure:** correctness of answers against the database, and whether the bot refuses questions the data can't answer.

**Success when:** the bot answers spending and balance questions correctly from the database, and refuses questions it can't answer from the data.

**Why first:** it's the biggest change in what the app can do, and it reuses the Telegram bot as the chat interface.

**Result:** built. See [AGENT.md](AGENT.md) for how it works.

### 2. Eval suite

**Hypothesis:** a larger, repeatable eval suite will catch regressions from prompt and model changes that the current 13-case benchmark misses.

**Setup:** turn the original 13-case benchmark into a real eval suite:

- 100+ test cases for extraction, plus test questions for the experiment 1 agent
- Results saved per run so runs can be compared
- A regression check on every prompt or model change
- An LLM judging free-text agent answers

**Measure:** per-case pass/fail and accuracy per run, compared with the previous run.

**Success when:** one command runs the suite and shows what improved and what regressed against the last run.

**Status:** built. See [server/evals/README.md](../server/evals/README.md). Baselines are still to be recorded.

### 3. Fine-tuned 1B model

**Hypothesis:** fine-tuning `llama3.2:1b` on this app's own data brings it close to `gemma3:4b` accuracy while keeping its speed advantage.

**Setup:**

- Saved transactions as input/output pairs
- Corrections made with ✏️ Correct in Telegram as fixed examples
- LoRA fine-tuning with MLX on a Mac, or Unsloth
- Quantize the result and serve it in Ollama

**Measure:** extraction accuracy and latency from the experiment 2 eval suite, against `gemma3:4b` and the base 1B model.

**Success when:** the fine-tuned 1B model is close to `gemma3:4b` accuracy at roughly 4× the speed.

### 4. RAG over receipts and documents

**Hypothesis:** storing OCR text and transaction notes as embeddings in pgvector (inside the existing Postgres) lets users find past purchases that keyword search alone misses.

**Setup:** embed receipts and notes, then support questions like:

- *"When did I last buy a phone charger, and where?"*
- *"Is my laptop still under warranty?"* (from a saved receipt photo)

Compare vector search, keyword search, and a combination of both.

**Measure:** retrieval quality (does the right receipt come back?) as cases in the eval suite.

**Success when:** questions about past purchases return the right receipt, and the eval suite covers retrieval quality.

### 5. LLM observability

**Hypothesis:** tracing every LLM call makes bad results traceable to their cause and shows whether extraction quality improves over time.

**Setup:** add tracing with Langfuse or OpenTelemetry alongside the existing Grafana stack. For each LLM call, track:

- The prompt and response
- Latency and token count
- Whether the user later corrected the result

**Measure:** extraction correction rate over time, and time to find the cause of a bad result.

**Success when:** a Grafana panel shows extraction correction rate over time, and any bad result can be traced back to its prompt.

---

## Changing the order

The order above suits product building, since each experiment uses what the one before produced. Evals (experiment 2) come before fine-tuning and RAG because those experiments need the eval suite to measure their results.
