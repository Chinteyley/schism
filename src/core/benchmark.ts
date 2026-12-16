import { readFileSync } from 'node:fs';
import type {
  BenchmarkArmId,
  BenchmarkArmResult,
  CandidateFinding,
  SavantUsage,
  VerifiedFinding
} from '../types.ts';
import { buildBm25IndexFromDir } from './bm25.ts';
import { QJS_BINARY } from './corpus.ts';
import {
  buildMutantQuickJs,
  MUTANT_DIR,
  SILENT_MUTATIONS
} from './mutations.ts';
import { computeVerdict, executeProbeAcrossEngines, verifyCandidateFinding } from './oracle.ts';
import { callSavant } from './savant.ts';
import { parseCandidatesFromSavant, SCHISM_SYSTEM_PROMPT } from './sweeps.ts';

export interface BenchmarkSweepPrompt {
  id: string;
  chapter: string;
  bm25Query: string;
  prompt: string;
  targetMutationIds: string[];
}

/**
 * 4 broad, unhinted chapter-level conformance sweeps used identically across all benchmark arms
 * (BM25 128K RAG, BM25 384K RAG, and Full ~1.8M ContextMax).
 * Zero mention of which functions or lines were mutated.
 */
export const BENCHMARK_SWEEPS: BenchmarkSweepPrompt[] = [
  {
    id: 'bench-array',
    chapter: 'Chapter 23.1 — Array.prototype Built-ins',
    bm25Query:
      'Array.prototype built-in methods ECMA-262 quickjs array fast path coercion order overlapping copy SameValueZero getter order',
    prompt: [
      'AUDIT CHAPTER: ECMA-262 Section 23.1 (Array Objects — Array.prototype methods).',
      'Cross-check the ENTIRE Array.prototype implementation in quickjs.c against every normative step in ECMA-262.',
      'Look specifically for silent conformance bugs that pass ordinary tests: equality semantics (SameValueZero vs StrictEq on NaN/-0), overlapping range copy direction, argument coercion order (start vs end valueOf side effects), and observable property getter order on array-like objects.',
      'Emit up to 8 high-confidence, distinct, synchronous JS probes in JSON format { "findings": [...] }.'
    ].join('\n'),
    targetMutationIds: [
      'mut-01-array-includes-nan',
      'mut-02-array-copywithin-overlap',
      'mut-03-array-fill-order',
      'mut-04-array-toreversed-order'
    ]
  },
  {
    id: 'bench-string',
    chapter: 'Chapter 22.1 — String.prototype Built-ins',
    bm25Query:
      'String.prototype built-in methods ECMA-262 quickjs string coercion order padStart padEnd repeat slice NaN RangeError toString side effect',
    prompt: [
      'AUDIT CHAPTER: ECMA-262 Section 22.1 (String Objects — String.prototype methods & StringPad).',
      'Cross-check the String.prototype C implementation in quickjs.c against every normative step in ECMA-262.',
      'Look specifically for silent conformance bugs: early-return boundary conditions before coercing optional arguments (e.g. fillString toString side effects), ToIntegerOrInfinity handling of NaN / Infinity / negative values, and argument coercion order (start vs end valueOf side effects).',
      'Emit up to 8 high-confidence, distinct, synchronous JS probes in JSON format { "findings": [...] }.'
    ].join('\n'),
    targetMutationIds: [
      'mut-05-string-pad-equal-len',
      'mut-06-string-repeat-nan',
      'mut-07-string-slice-order'
    ]
  },
  {
    id: 'bench-object',
    chapter: 'Chapter 20.1 — Object Static & Prototype Operations',
    bm25Query:
      'Object static methods ECMA-262 quickjs SameValue SameValueZero negative zero ToObject ToPropertyKey argument evaluation order',
    prompt: [
      'AUDIT CHAPTER: ECMA-262 Section 20.1 (Object Objects — static & prototype methods).',
      'Cross-check Object.* implementations in quickjs.c against every normative step in ECMA-262.',
      'Look specifically for silent conformance bugs: SameValue vs SameValueZero (+0 vs -0), ToObject(O) vs ToPropertyKey(P) evaluation and error-throwing order, and internal method invariant violations.',
      'Emit up to 8 high-confidence, distinct, synchronous JS probes in JSON format { "findings": [...] }.'
    ].join('\n'),
    targetMutationIds: ['mut-08-object-is-negzero', 'mut-09-object-hasown-order']
  },
  {
    id: 'bench-math-number-collections',
    chapter: 'Chapters 21 & 24 — Math, Number & Keyed Collections (Map/Set)',
    bm25Query:
      'Math Number Map Set built-in methods ECMA-262 quickjs negative zero canonicalize key MAX_SAFE_INTEGER boundary sign isSafeInteger',
    prompt: [
      'AUDIT CHAPTER: ECMA-262 Sections 21.1 (Number), 21.3 (Math), and 24.1–24.2 (Map & Set).',
      'Cross-check Number.*, Math.*, and Map/Set C implementations in quickjs.c against every normative step in ECMA-262.',
      'Look specifically for silent conformance bugs: -0 preservation or canonicalization (-0 vs +0 in Math functions and Map/Set keys), off-by-one boundary comparisons at MAX_SAFE_INTEGER / MIN_SAFE_INTEGER, and NaN/Infinity edge cases.',
      'Emit up to 8 high-confidence, distinct, synchronous JS probes in JSON format { "findings": [...] }.'
    ].join('\n'),
    targetMutationIds: [
      'mut-10-math-sign-negzero',
      'mut-11-number-issafe-boundary',
      'mut-12-map-set-negzero-key'
    ]
  }
];

function attributeToMutation(
  cand: CandidateFinding,
  appliedLines: Record<string, number>
): string | null {
  const clauseNorm = cand.specClauseId.toLowerCase();
  // 1. Exact specClauseId match
  for (const mut of SILENT_MUTATIONS) {
    if (clauseNorm === mut.specClauseId.toLowerCase()) {
      return mut.id;
    }
  }
  // 2. Clause substring match (e.g. sec-string.prototype.padstart -> mut-05-string-pad-equal-len)
  if (clauseNorm.includes('padstart') || clauseNorm.includes('padend') || clauseNorm.includes('stringpad')) {
    return 'mut-05-string-pad-equal-len';
  }
  // 3. C file + line proximity within ±60 lines of the mutated anchor
  for (const mut of SILENT_MUTATIONS) {
    const targetLine = appliedLines[mut.id];
    if (targetLine && cand.implFile === mut.file && Math.abs(cand.implLine - targetLine) <= 60) {
      return mut.id;
    }
  }
  return null;
}

export async function runBenchmarkArm(opts: {
  arm: BenchmarkArmId;
  logPath?: string;
  reasoningEffort?: 'low' | 'high' | 'max';
  sweeps?: BenchmarkSweepPrompt[];
}): Promise<{
  result: BenchmarkArmResult;
  usageRecords: SavantUsage[];
  findings: VerifiedFinding[];
}> {
  const info = buildMutantQuickJs();
  const sweeps = opts.sweeps ?? BENCHMARK_SWEEPS;
  const fullPrefix = readFileSync(info.mutantPrefixPath, 'utf8');
  const bm25Index = opts.arm === 'full_contextmax' ? null : buildBm25IndexFromDir(MUTANT_DIR);

  const labelMap: Record<BenchmarkArmId, string> = {
    bm25_128k: 'BM25 RAG (128K cap)',
    bm25_384k: 'BM25 RAG (384K cap)',
    hybrid_1m: 'Hybrid RAG (1M cap)',
    grep_agent: 'Grep Agent Loop',
    full_contextmax: 'SCHISM ContextMax (Full ~1.8M Cached)'
  };

  const capMap: Record<BenchmarkArmId, number> = {
    bm25_128k: 128_000,
    bm25_384k: 384_000,
    hybrid_1m: 1_000_000,
    grep_agent: 384_000,
    full_contextmax: 4_000_000
  };

  const tokenCap = capMap[opts.arm];
  const usageRecords: SavantUsage[] = [];
  const findings: VerifiedFinding[] = [];
  const hitMutations = new Set<string>();
  const startedAt = performance.now();

  let emittedCandidates = 0;
  let confirmedValid = 0;
  let decidedCount = 0;

  const runOneSweep = async (sweep: BenchmarkSweepPrompt) => {
    let contextText: string;
    let cacheKey: string;

    if (opts.arm === 'full_contextmax') {
      contextText = fullPrefix;
      cacheKey = info.mutantPromptCacheKey;
    } else {
      const retrieved = bm25Index!.retrieveContext(sweep.bm25Query, tokenCap);
      contextText = retrieved.text;
      cacheKey = `schism-rag-${opts.arm}-${sweep.id}`;
    }

    const callRes = await callSavant({
      systemPrompt: SCHISM_SYSTEM_PROMPT,
      cachedPrefix: contextText,
      userSuffix: sweep.prompt + '\nBe concise: once you find the clear divergences in this chapter, immediately emit the JSON.',
      promptCacheKey: cacheKey,
      reasoningEffort: opts.reasoningEffort ?? 'low',
      logPath: opts.logPath,
      label: `bench:${opts.arm}:${sweep.id}`
    });

    usageRecords.push(callRes.usage);
    const candidates = parseCandidatesFromSavant(callRes.content, `${opts.arm}-${sweep.id}`);
    emittedCandidates += candidates.length;

    for (const cand of candidates) {
      const [mutantVerified, cleanOutcomes] = await Promise.all([
        verifyCandidateFinding(cand, {
          qjsBinary: info.mutantBinaryPath,
          requireValidCitation: false
        }),
        executeProbeAcrossEngines(cand.probeJs, { qjsBinary: QJS_BINARY })
      ]);

      const cleanVerdict = computeVerdict(cleanOutcomes).verdict;
      const isConfirmedOnMutant =
        mutantVerified.verdict === 'CONFIRMED_UNANIMOUS' ||
        mutantVerified.verdict === 'CONFIRMED_SPEC_MAJORITY';

      if (isConfirmedOnMutant || mutantVerified.verdict === 'REFUTED') {
        decidedCount++;
      }

      if (isConfirmedOnMutant) {
        confirmedValid++;
        if (cleanVerdict === 'REFUTED') {
          const mutId = attributeToMutation(cand, info.appliedLines);
          if (mutId) {
            hitMutations.add(mutId);
            mutantVerified.matchedMutationId = mutId;
            mutantVerified.novelty = 'MUTATION_HIT';
          }
        }
      }

      findings.push(mutantVerified);
    }
  };

  if (opts.arm === 'full_contextmax' && sweeps.length > 1) {
    // Warm the ~1.84M-token mutant prefix cache on sweep 0 first, then fan out remaining sweeps 2 at a time
    // (2 * 1.84M = 3.68M < SubQ's 5M concurrent input token limit)
    await runOneSweep(sweeps[0]!);
    for (let i = 1; i < sweeps.length; i += 2) {
      await Promise.all(sweeps.slice(i, i + 2).map(runOneSweep));
    }
  } else {
    // RAG arms are <=384K each, so 2-way concurrency stays well under rate limits
    for (let i = 0; i < sweeps.length; i += 2) {
      await Promise.all(sweeps.slice(i, i + 2).map(runOneSweep));
    }
  }

  const totalPromptTokens = usageRecords.reduce((s, u) => s + u.promptTokens, 0);
  const totalCachedTokens = usageRecords.reduce((s, u) => s + u.cachedTokens, 0);
  const totalCompletionTokens = usageRecords.reduce((s, u) => s + u.completionTokens, 0);
  const estimatedListUsd = Number(usageRecords.reduce((s, u) => s + u.estimatedListUsd, 0).toFixed(6));

  const result: BenchmarkArmResult = {
    arm: opts.arm,
    label: labelMap[opts.arm],
    contextTokenCap: tokenCap,
    status: 'completed',
    confirmedMutations: hitMutations.size,
    totalMutations: SILENT_MUTATIONS.length,
    emittedCandidates,
    confirmedValid,
    precisionOverDecided: decidedCount > 0 ? Number((confirmedValid / decidedCount).toFixed(4)) : null,
    totalPromptTokens,
    totalCachedTokens,
    totalCompletionTokens,
    estimatedListUsd,
    wallClockMs: Math.round(performance.now() - startedAt),
    hitMutationIds: [...hitMutations].sort()
  };

  return { result, usageRecords, findings };
}
