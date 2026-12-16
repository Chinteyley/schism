import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  BenchmarkArmId,
  BenchmarkArmResult,
  RunArtifact,
  SavantUsage,
  VerifiedFinding
} from '../types.ts';
import { BENCHMARK_SWEEPS, runBenchmarkArm } from './benchmark.ts';
import { buildBm25IndexFromDir } from './bm25.ts';
import { CACHE_DIR, matchHeldOutTest262, prepareCorpus, PROJECT_ROOT, sha256 } from './corpus.ts';
import { MUTANT_DIR, SILENT_MUTATIONS, verifyAllMutations } from './mutations.ts';
import { runWildSweep, WILD_SWEEP_PLANS } from './sweeps.ts';

export const DATA_DIR = join(PROJECT_ROOT, 'data');
export const LATEST_ARTIFACT_PATH = join(DATA_DIR, 'latest-run.json');

export function summarizeUsage(records: SavantUsage[]): RunArtifact['usageSummary'] {
  const totalPromptTokens = records.reduce((s, r) => s + r.promptTokens, 0);
  const totalCachedTokens = records.reduce((s, r) => s + r.cachedTokens, 0);
  const totalCompletionTokens = records.reduce((s, r) => s + r.completionTokens, 0);
  const totalReasoningTokens = records.reduce((s, r) => s + r.reasoningTokens, 0);
  const estimatedListUsd = Number(records.reduce((s, r) => s + r.estimatedListUsd, 0).toFixed(6));
  const avgCacheHitRatio =
    totalPromptTokens > 0 ? Number((totalCachedTokens / totalPromptTokens).toFixed(4)) : 0;

  return {
    requests: records.length,
    totalPromptTokens,
    totalCachedTokens,
    totalCompletionTokens,
    totalReasoningTokens,
    avgCacheHitRatio,
    estimatedListUsd
  };
}

export function saveRunArtifact(artifact: RunArtifact, outPath = LATEST_ARTIFACT_PATH): RunArtifact {
  mkdirSync(DATA_DIR, { recursive: true });
  const copy = { ...artifact };
  delete copy.artifactSha256;
  const canonical = JSON.stringify(copy, null, 2);
  const hash = sha256(canonical);
  const finalArtifact: RunArtifact = { ...copy, artifactSha256: hash };
  writeFileSync(outPath, JSON.stringify(finalArtifact, null, 2), 'utf8');
  return finalArtifact;
}

export async function runFullPipeline(options?: {
  sweepIds?: string[];
  benchmarkArms?: BenchmarkArmId[];
  reasoningEffort?: 'low' | 'high' | 'max';
  skipWild?: boolean;
  skipBenchmark?: boolean;
  mergeExisting?: boolean;
}): Promise<RunArtifact> {
  const manifest = prepareCorpus();
  const prefix = readFileSync(manifest.prefix.path, 'utf8');
  const existing: RunArtifact | null =
    options?.mergeExisting && existsSync(LATEST_ARTIFACT_PATH)
      ? (JSON.parse(readFileSync(LATEST_ARTIFACT_PATH, 'utf8')) as RunArtifact)
      : null;

  const runId = existing?.runId ?? `schism-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const runLogPath = join(CACHE_DIR, 'runs', runId, 'savant-log.jsonl');
  mkdirSync(join(CACHE_DIR, 'runs', runId), { recursive: true });

  const usageRecords: SavantUsage[] = existing ? [...existing.usageRecords] : [];
  const wildFindings: VerifiedFinding[] = existing
    ? existing.wildFindings.map((f) => {
        if (f.verdict === 'CONFIRMED_UNANIMOUS' || f.verdict === 'CONFIRMED_SPEC_MAJORITY') {
          const hits = matchHeldOutTest262(f.specClauseId, `${f.title} ${f.hypothesis}`);
          return {
            ...f,
            novelty: hits.length > 0 ? 'KNOWN_TEST262' : 'CANDIDATE_NOVEL',
            matchedTest262: hits.length > 0 ? hits : undefined
          };
        }
        return f;
      })
    : [];
  const benchmarkArms: BenchmarkArmResult[] = existing ? [...existing.benchmarkArms] : [];

  // 1. Verify all 12 silent mutations + compute chapter-query BM25 retrieval blindness
  console.log('[schism] Verifying 12 silent mutations + BM25 retrieval blindness...');
  const bm25Index = buildBm25IndexFromDir(MUTANT_DIR);
  const mutationSuite = await verifyAllMutations((specClauseId, file, line) => {
    const mut = SILENT_MUTATIONS.find((m) => m.specClauseId === specClauseId && m.file === file);
    const sweep =
      BENCHMARK_SWEEPS.find((s) => mut && s.targetMutationIds.includes(mut.id)) ??
      BENCHMARK_SWEEPS[0]!;
    const rankedCode = bm25Index.rank(sweep.bm25Query, 'code');
    const pos = rankedCode.findIndex(
      (r) => r.chunk.source === file && line >= r.chunk.startLine && line <= r.chunk.endLine
    );
    const ctx128 = bm25Index.retrieveContext(sweep.bm25Query, 128_000);
    const ctx384 = bm25Index.retrieveContext(sweep.bm25Query, 384_000);
    const in128k = ctx128.selectedChunks.some(
      (c) => c.kind === 'code' && c.source === file && line >= c.startLine && line <= c.endLine
    );
    const in384k = ctx384.selectedChunks.some(
      (c) => c.kind === 'code' && c.source === file && line >= c.startLine && line <= c.endLine
    );
    return { rank: pos === -1 ? null : pos + 1, in128k, in384k };
  });

  const ranks = mutationSuite
    .map((m) => m.bm25RankOfGuiltyChunk)
    .filter((r): r is number => r !== null)
    .sort((a, b) => a - b);
  const medianRank = ranks.length > 0 ? ranks[Math.floor(ranks.length / 2)]! : null;
  const retrievalBlindnessSummary = {
    totalTargets: mutationSuite.length,
    bm25RecallAt128k: Number(
      (mutationSuite.filter((m) => m.in128kRagBudget).length / mutationSuite.length).toFixed(4)
    ),
    bm25RecallAt384k: Number(
      (mutationSuite.filter((m) => m.in384kRagBudget).length / mutationSuite.length).toFixed(4)
    ),
    fullContextRecall: 1,
    medianGuiltyChunkRank: medianRank
  };

  // Helper to persist incremental progress after each sweep/arm
  const checkpoint = () => {
    const artifact: RunArtifact = {
      schemaVersion: '1.0.0',
      runId,
      createdAt: new Date().toISOString(),
      mode: usageRecords.length > 0 ? 'live_savant' : 'local_oracle_verified',
      manifest,
      usageSummary: summarizeUsage(usageRecords),
      usageRecords,
      wildFindings,
      mutationSuite,
      benchmarkArms,
      retrievalBlindnessSummary
    };
    saveRunArtifact(artifact);
    saveRunArtifact(artifact, join(CACHE_DIR, 'runs', runId, 'artifact.json'));
  };

  checkpoint();

  // 2. Live Wild Sweeps on unmutated quickjs-ng (full ~1.84M-token cached prefix)
  if (!options?.skipWild) {
    const selectedPlans = options?.sweepIds?.length
      ? WILD_SWEEP_PLANS.filter((p) => options.sweepIds!.includes(p.id))
      : WILD_SWEEP_PLANS;

    // Run 2 sweeps concurrently (3.68M < 5M concurrent input token limit) to maximize prefix cache utilization
    for (let i = 0; i < selectedPlans.length; i += 2) {
      const batch = selectedPlans.slice(i, i + 2);
      const results = await Promise.all(
        batch.map(async (plan) => {
          console.log(`[schism] Running live Savant wild sweep: ${plan.id} (${plan.name})...`);
          const res = await runWildSweep({
            prefix,
            promptCacheKey: manifest.prefix.promptCacheKey,
            plan,
            maxCandidates: 8,
            logPath: runLogPath,
            reasoningEffort: options?.reasoningEffort ?? 'low'
          });
          const confirmed = res.verified.filter(
            (v) => v.verdict === 'CONFIRMED_UNANIMOUS' || v.verdict === 'CONFIRMED_SPEC_MAJORITY'
          );
          const novel = confirmed.filter((v) => v.novelty === 'CANDIDATE_NOVEL');
          console.log(
            `[schism]   -> ${plan.id}: prompt=${res.usage.promptTokens.toLocaleString()} cached=${res.usage.cachedTokens.toLocaleString()} (${Math.round(res.usage.cacheHitRatio * 100)}%) latency=${(res.usage.latencyMs / 1000).toFixed(1)}s | candidates=${res.rawCandidateCount} confirmed=${confirmed.length} novel=${novel.length}`
          );
          return res;
        })
      );
      for (const res of results) {
        usageRecords.push(res.usage);
        wildFindings.push(...res.verified);
      }
      checkpoint();
    }
  }

  // 3. Live Head-to-Head RAG vs ContextMax Benchmark on the 12-mutation QuickJS build
  if (!options?.skipBenchmark) {
    const arms: BenchmarkArmId[] = options?.benchmarkArms ?? [
      'bm25_128k',
      'bm25_384k',
      'full_contextmax'
    ];
    for (const arm of arms) {
      console.log(`[schism] Running live Savant benchmark arm: ${arm}...`);
      const armRes = await runBenchmarkArm({
        arm,
        logPath: runLogPath,
        reasoningEffort: options?.reasoningEffort ?? 'high'
      });
      usageRecords.push(...armRes.usageRecords);
      const existingIdx = benchmarkArms.findIndex((a) => a.arm === armRes.result.arm);
      if (existingIdx !== -1) benchmarkArms[existingIdx] = armRes.result;
      else benchmarkArms.push(armRes.result);
      console.log(
        `[schism]   -> ${arm}: mutations=${armRes.result.confirmedMutations}/${armRes.result.totalMutations} (${armRes.result.hitMutationIds.join(', ')}) | prompt=${armRes.result.totalPromptTokens.toLocaleString()} cached=${armRes.result.totalCachedTokens.toLocaleString()} | cost=$${armRes.result.estimatedListUsd.toFixed(4)}`
      );
      checkpoint();
    }
  }

  const finalArtifact = saveRunArtifact({
    schemaVersion: '1.0.0',
    runId,
    createdAt: new Date().toISOString(),
    mode: usageRecords.length > 0 ? 'live_savant' : 'local_oracle_verified',
    manifest,
    usageSummary: summarizeUsage(usageRecords),
    usageRecords,
    wildFindings,
    mutationSuite,
    benchmarkArms,
    retrievalBlindnessSummary
  });
  return finalArtifact;
}
