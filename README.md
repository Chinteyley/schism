# SCHISM

**Whole-Spec × Whole-Implementation Conformance Auditing powered by SubQ Savant 1.4 (4M Context).**

Give **SCHISM** an entire normative specification and an entire production implementation in **one cached 1.84M-token request** — no chunking, no RAG, no LLM-as-judge. It hands back minimal JavaScript repros that **mechanically prove** where the implementation violates the spec across **four independent local JS engines**.

![SCHISM Wild Conformance Findings](assets/dashboard-wild.png)

---

## Headline Results (100% Live `subq-savant-1.4` + Mechanically Verified)

### 1. Real-World Zero-Day Conformance Audit (`tc39/ecma262` × `quickjs-ng` HEAD)

Without exposing `tests/`, `test262/`, or `test262_errors.txt` (strictly held out), SCHISM packed the **entire ECMA-262 specification** (`2,229` clauses, commit `7cff4afe1d`) and the **entire QuickJS-NG C runtime** (`88,864` LOC across 20 `.c`/`.h` files, commit `6ec2310780`) into a single deterministic **`1,839,275`-token** cached prefix (`prompt_cache_key`) and audited unmutated `quickjs-ng` HEAD:

- **16 / 19 candidates (84.2% precision)** mechanically confirmed across **4 local engines** (`qjs` target vs `@engine262/engine262`, Node V8, and Bun JSC) — **16/16 reproduced deterministically via `bun run schism verify`**.
- **14 / 16 are candidate novel bugs** not present in `quickjs-ng/test262_errors.txt` (which contains only 64 error lines across ~50,000 Test262 tests).
- **100.0% prefix cache hit** on cached sweeps (`1,839,232 / 1,839,275` tokens at `$0.01/M` cached — **~$0.03 per full-codebase sweep**).

#### Selected Mechanically Confirmed Novel Divergences in `quickjs-ng` HEAD

| Bug | Spec Clause | Exact C Line | QuickJS-NG | `engine262` = V8 = JSC |
| --- | --- | --- | --- | --- |
| **`%TypedArray%.prototype.set` silent data corruption** on shared `ArrayBuffer` with different element types | `sec-settypedarrayfromtypedarray` | `quickjs.c:60502` | `[1,0,0,0]` | `[1,2,3,4]` |
| **`RegExp.escape` corrupts UTF-16 surrogate pairs** (escapes code units instead of code points) | `sec-regexp.escape` | `quickjs.c:50057` | `[12,"\\ud83d\\ude00"]` | `[2,"😀"]` |
| **`Map.groupBy` / `Object.groupBy` leaks `globalThis`** as callback `thisArg` instead of `undefined` | `sec-groupby` | `quickjs.c:54221` | `false` | `true` |
| **`Array.from` reads `items[Symbol.iterator]` twice** (uses second getter read) | `sec-array.from` | `quickjs.c:43513` | `[2,1]` | `[1,1]` |
| **`Set.prototype.difference` invokes user-overridden `Set.prototype.add`** | `sec-set.prototype.difference` | `quickjs.c:54899` | `[[1,2],[1,2]]` | `[[],[1,2]]` |
| **`ArrayBuffer.prototype.slice` throws `TypeError`** instead of copying valid prefix when source shrinks during species construction | `sec-arraybuffer.prototype.slice` | `quickjs.c:60199` | `"TypeError"` | `8` |
| **`ArrayBuffer.prototype.resize` coerces `newLength`** before checking resizability | `sec-arraybuffer.prototype.resize` | `quickjs.c:60083` | `true` | `false` |
| **`ArrayBuffer.prototype.maxByteLength` returns `16`** instead of `0` on detached resizable buffer | `sec-get-arraybuffer.prototype.maxbytelength` | `quickjs.c:60841` | `16` | `0` |
| **`String.prototype.matchAll` reads `Symbol.matchAll`** before `IsRegExp`/flags check | `sec-string.prototype.matchall` | `quickjs.c:47935` | `["ok",["matchAll","match","flags"]]` | `["ok",["match","flags","matchAll"]]` |
| **`RegExp.prototype.test` skips `ToString(S)`** before `RegExpExec` | `sec-regexp.prototype.test` | `quickjs.c:50452` | `"number"` | `"string"` |
| **`Array.prototype.find*` passes raw primitive `this`** instead of `ToObject(this)` | `sec-findviapredicate` | `quickjs.c:44394` | `["string","string"]` | `["object","object"]` |
| **`Map.prototype.getOrInsertComputed` reorders entry** inserted during callback instead of updating in place *(ES2026)* | `sec-map.prototype.getorinsertcomputed` | `quickjs.c:54056` | `[["x","y","a"],42]` | `[["x","a","y"],42]` *(engine262 = JSC)* |

See [AUDIT_REPORT.md](AUDIT_REPORT.md) and [data/latest-run.json](data/latest-run.json) for all 16 confirmed probes, exact citations, and cryptographic run hashes.

---

### 2. Contamination-Proof Benchmark: Why RAG & Short Context Structurally Fail

To prove this workload **cannot** be matched by short-context RAG/retrieval, we planted **12 comment-free, 1–3 line silent semantic mutations** across 60K LOC of `quickjs.c` (e.g., `JS_EQ_STRICT` instead of `JS_EQ_SAME_VALUE_ZERO` on dense fast arrays, swapped `start`/`end` coercion order, omitted `-0` key canonicalization, `< MAX_SAFE_INTEGER` off-by-one). All 12 compile cleanly, pass QuickJS smoke tests, and are mechanically verified (`clean qjs = REFUTED` → `mutant qjs = CONFIRMED_UNANIMOUS`).

We ran the **exact same model (`subq-savant-1.4`)** and **exact same 4 unhinted chapter sweeps** across three context budgets:

| Condition | Context Budget | Silent Mutations Caught | Recall | Prompt Tokens | Cached Tokens | Est. List Cost |
| --- | --- | --- | --- | --- | --- | --- |
| **BM25 RAG (128K cap)** | 128K tokens | **3 / 12** | **25.0%** | 496,050 | 245,888 | $0.0546 |
| **BM25 RAG (384K cap)** | 384K tokens | **7 / 12** | **58.3%** | 1,480,016 | 0 | $0.1838 |
| **SCHISM ContextMax (Full Prefix)** | **~1.84M tokens (1 prefix)** | **11 / 12** | **91.7%** | 7,356,027 | **5,516,672 (75.0%)** | **$0.2836** |

![SCHISM RAG vs ContextMax Benchmark](assets/dashboard-benchmark.png)

**Why RAG fails here:** You cannot grep or embed for an *omitted* spec step or swapped coercion order spanning 2,229 spec clauses and 88,864 lines of C. Even with chapter-targeted queries, BM25 at 128K only retrieves 42% of the guilty C chunks (and 58% at 384K). Holding **both complete artifacts simultaneously** in Savant 1.4's 4M window lifts recall from **25.0% → 91.7% (3.67×)** for **$0.28 total** via prefix caching.

---

## How We Used SubQ Savant (`subq-savant-1.4`)

1. **Single-Request Dual-Artifact Packing (`src/core/corpus.ts`):**
   - Strips non-normative HTML chrome from `tc39/ecma262/spec.html` while keeping every `<<<CLAUSE id="...">>>` and algorithm step verbatim (`2.28 MB`).
   - Packs all 20 core `quickjs-ng` `.c`/`.h` runtime files with 1-based line numbers (`3.00 MB`, strictly excluding `tests/`, `test262*`, `test262_errors.txt`, and `docs/`).
   - Joins both into one deterministic **5.77 MB / 1,839,275-token** prefix hashed to `prompt_cache_key = "schism-ecma262-qjs-fdf4db884b887ab9"`.
2. **Prefix-Cached Streaming Multi-Sweep Auditing (`src/core/savant.ts`, `src/core/sweeps.ts`):**
   - Calls `https://api.subq.ai/v1/chat/completions` (`model: "subq-savant-1.4"`, `stream: true`, `stream_options: { include_usage: true }`, pinned `prompt_cache_key`, uncapped output tokens so reasoning never truncates JSON output).
   - Across our full 15-request E2E run (wild sweeps + 3-arm benchmark): **14,849,966 total prompt tokens**, **11,280,256 cached tokens (76.0% overall; up to 100.0% per cached sweep)**, total estimated list cost **$0.6503**.
3. **Zero LLM-as-Judge Mechanical Oracle (`src/core/oracle.ts`):**
   - Savant never supplies the expected verdict — it emits only `{ specClauseId, implFile, implLine, probeJs }`.
   - SCHISM mechanically checks that `specClauseId` and `implFile:implLine` exist verbatim, then executes `probeJs` across **4 local engines** in ~100ms (`qjs` compiled from pinned SHA, `@engine262/engine262`, Node V8, Bun JSC).
   - A bug is `CONFIRMED_UNANIMOUS` **iff** `engine262 === V8 === JSC` and `qjs !== engine262`. Oracle splits are logged transparently as `ORACLE_DISAGREEMENT` and never counted.

![SCHISM Live 4-Engine Oracle & Pluggable TargetAdapter](assets/dashboard-playground.png)

---

## Beyond JavaScript: Pluggable `TargetAdapter`

`ECMA-262 × QuickJS-NG` is the hardest public zero-false-positive proof case. SCHISM's core engine (`src/core/adapter.ts`) is a 27-line `TargetAdapter` interface that points the same dual-artifact ContextMax pipeline at any spec × implementation pair with a deterministic oracle:

- **Databases:** ISO SQL / PostgreSQL spec × SQLite / DuckDB / LibSQL
- **Protocols & Security:** RFC 9110–9114 / OAuth 2.1 × HTTP proxies, parsers, or auth SDKs
- **Regulated Standards:** FHIR / ISO 20022 × validator services
- **Legacy-to-Rewrite Migrations:** Legacy COBOL/Java monolith × Go/Rust rewrite (differential equivalence)

---

## Quickstart & Independent Verification

Requires [Bun](https://bun.sh), Node.js, `cmake`, and `clang`/`gcc`.

```bash
bun install

# 1. Verify every confirmed finding in data/latest-run.json locally across 4 engines (~2s, no API key needed)
bun run schism verify

# 2. Launch the interactive forensic dashboard with live 4-engine re-execution
bun run schism web
# -> http://localhost:4173

# 3. Run unit & oracle tests
bun test

# 4. Run your own live SubQ Savant 1.4 audit or full RAG vs ContextMax benchmark
export SUBQ_API_KEY="sk-..."
bun run schism prepare
bun run schism audit --sweeps typedarray-rab,regexp-unicode-string,collections-builtins --effort low
bun run schism benchmark --arms bm25_128k,bm25_384k,full_contextmax --effort low
```

## Project Layout

```text
src/
  types.ts                   # Canonical schemas for corpus, oracle outcomes, mutations, and artifacts
  cli.ts                     # CLI: prepare | audit | mutate-verify | benchmark | full | verify | report | web
  core/
    adapter.ts               # Pluggable 27-LOC TargetAdapter interface
    adapter-ecma262.ts       # Flagship ECMA-262 x QuickJS-NG adapter
    corpus.ts                # Deterministic spec+code packer, SHA manifest, held-out test262 classifier
    oracle.ts                # 4-engine deterministic differential runner (qjs, engine262, V8, JSC)
    engine262-worker.ts      # Isolated @engine262/engine262 subprocess worker
    savant.ts                # Streaming SubQ Savant 1.4 client with prompt_cache_key + JSONL logging
    sweeps.ts                # Subsystem sweep plans and Zod candidate parser
    mutations.ts             # 12 comment-free silent semantic mutations + mutant builder + smoke tests
    bm25.ts                  # Deterministic BM25 chunked index for 128K / 384K RAG baselines
    benchmark.ts             # Head-to-head contamination-proof mutation attribution runner
    runner.ts                # End-to-end checkpointing pipeline
    report.ts                # Grounded AUDIT_REPORT.md generator
  web/
    server.ts                # Bun server + /api/reexecute & /api/verify-all live oracle endpoints
    index.html / styles.css / app.tsx
data/latest-run.json         # Cryptographically hashed live Savant run artifact (independently verifiable)
AUDIT_REPORT.md              # Auto-generated report of all live telemetry, benchmarks, and 16 probes
tests/oracle.test.ts         # Anti-leakage, pure verdict gate, and live 4-engine oracle tests
```
