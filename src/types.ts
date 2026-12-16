export type EngineName = 'qjs' | 'engine262' | 'v8' | 'jsc';

export type EngineRunStatus =
  | 'value'
  | 'throw'
  | 'syntax_error'
  | 'timeout'
  | 'crash';

export interface EngineOutcome {
  engine: EngineName;
  status: EngineRunStatus;
  /** Canonical serialized representation when status === 'value' */
  value?: string;
  /** Error constructor name (e.g. TypeError, RangeError) when status === 'throw' */
  errorName?: string;
  /** Error detail for debugging (never used in cross-engine equality) */
  errorMessage?: string;
  durationMs: number;
  exitCode?: number | null;
}

export type VerdictClass =
  | 'CONFIRMED_UNANIMOUS'
  | 'CONFIRMED_SPEC_MAJORITY'
  | 'ORACLE_DISAGREEMENT'
  | 'REFUTED'
  | 'INVALID_CITATION'
  | 'INCONCLUSIVE';

export interface CitationCheck {
  clauseFound: boolean;
  clauseTitle?: string;
  specExcerpt?: string;
  fileFound: boolean;
  lineInBounds: boolean;
  codeExcerpt?: string;
}

export interface CandidateFinding {
  id: string;
  sweepId: string;
  title: string;
  specClauseId: string;
  specStepQuote: string;
  implFile: string;
  implLine: number;
  implLineEnd?: number;
  hypothesis: string;
  probeJs: string;
  severity: 'critical' | 'high' | 'medium';
}

export type NoveltyClass =
  | 'KNOWN_TEST262'
  | 'CANDIDATE_NOVEL'
  | 'MUTATION_HIT'
  | 'UNCLASSIFIED';

export interface VerifiedFinding extends CandidateFinding {
  citation: CitationCheck;
  outcomes: Record<EngineName, EngineOutcome>;
  verdict: VerdictClass;
  verdictReason: string;
  novelty: NoveltyClass;
  matchedTest262?: string[];
  matchedMutationId?: string;
  verifiedAt: string;
}

export interface ClauseEntry {
  id: string;
  title: string;
  section: string;
  startLine: number;
  endLine: number;
  byteLength: number;
}

export interface SourceFileEntry {
  name: string;
  bytes: number;
  lines: number;
  sha256: string;
}

export interface CorpusManifest {
  version: string;
  generatedAt: string;
  spec: {
    repo: string;
    commitSha: string;
    rawBytes: number;
    packedBytes: number;
    clauseCount: number;
    lines: number;
  };
  engine: {
    repo: string;
    commitSha: string;
    qjsBinaryPath: string;
    files: SourceFileEntry[];
    totalBytes: number;
    totalLines: number;
    excludedPatterns: string[];
  };
  prefix: {
    path: string;
    totalBytes: number;
    totalChars: number;
    estimatedTokensBpe: number;
    tokenEstimateNote: string;
    sha256: string;
    promptCacheKey: string;
  };
}

export interface SavantUsage {
  model: string;
  provider: 'subq' | 'vercel-ai-gateway';
  endpoint: 'chat.completions' | 'responses';
  requestId?: string;
  promptCacheKey: string;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cacheHitRatio: number;
  latencyMs: number;
  /** Estimated USD at advertised Savant list rates ($0.10/M uncached, $0.01/M cached, $0.50/M out) */
  estimatedListUsd: number;
}

export interface MutationSpec {
  id: string;
  name: string;
  category: string;
  file: string;
  specClauseId: string;
  specRule: string;
  description: string;
  /** Exact unique anchor string in pinned quickjs-ng source */
  search: string;
  /** Replacement introducing a silent 1-to-3 line spec omission */
  replace: string;
  /** Independent witness JS probe verified on clean (REFUTED) vs mutant (CONFIRMED_UNANIMOUS) */
  witnessProbeJs: string;
}

export interface MutationVerificationResult {
  id: string;
  name: string;
  category: string;
  file: string;
  line: number;
  specClauseId: string;
  specRule: string;
  description: string;
  compiled: boolean;
  smokePassed: boolean;
  cleanVerdict: VerdictClass;
  mutantVerdict: VerdictClass;
  cleanOutcomes: Record<EngineName, EngineOutcome>;
  mutantOutcomes: Record<EngineName, EngineOutcome>;
  witnessProbeJs: string;
  bm25RankOfGuiltyChunk: number | null;
  in128kRagBudget: boolean;
  in384kRagBudget: boolean;
  verified: boolean;
}

export type BenchmarkArmId =
  | 'bm25_128k'
  | 'bm25_384k'
  | 'hybrid_1m'
  | 'grep_agent'
  | 'full_contextmax';

export interface BenchmarkArmResult {
  arm: BenchmarkArmId;
  label: string;
  contextTokenCap: number;
  status: 'completed' | 'awaiting_api_key';
  confirmedMutations: number;
  totalMutations: number;
  emittedCandidates: number;
  confirmedValid: number;
  precisionOverDecided: number | null;
  totalPromptTokens: number;
  totalCachedTokens: number;
  totalCompletionTokens: number;
  estimatedListUsd: number;
  wallClockMs: number;
  hitMutationIds: string[];
}

export interface RunArtifact {
  schemaVersion: '1.0.0';
  runId: string;
  createdAt: string;
  mode: 'live_savant' | 'local_oracle_verified';
  manifest: CorpusManifest;
  usageSummary: {
    requests: number;
    totalPromptTokens: number;
    totalCachedTokens: number;
    totalCompletionTokens: number;
    totalReasoningTokens: number;
    avgCacheHitRatio: number;
    estimatedListUsd: number;
  };
  usageRecords: SavantUsage[];
  wildFindings: VerifiedFinding[];
  mutationSuite: MutationVerificationResult[];
  benchmarkArms: BenchmarkArmResult[];
  retrievalBlindnessSummary?: {
    totalTargets: number;
    bm25RecallAt128k: number;
    bm25RecallAt384k: number;
    fullContextRecall: number;
    medianGuiltyChunkRank: number | null;
  };
  artifactSha256?: string;
}
