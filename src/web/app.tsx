import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { EngineName, EngineOutcome, RunArtifact, VerdictClass, VerifiedFinding } from '../types.ts';

function formatOutcome(o: EngineOutcome): string {
  if (o.status === 'value') return o.value ?? 'undefined';
  if (o.status === 'throw') return `throw ${o.errorName ?? 'Error'}`;
  if (o.status === 'syntax_error') return 'SyntaxError';
  if (o.status === 'timeout') return 'Timeout';
  return `Crash (exit ${o.exitCode ?? '?'})`;
}

function verdictBadgeClass(v: VerdictClass): string {
  if (v === 'CONFIRMED_UNANIMOUS') return 'crimson';
  if (v === 'CONFIRMED_SPEC_MAJORITY') return 'amber';
  if (v === 'REFUTED') return 'emerald';
  if (v === 'ORACLE_DISAGREEMENT') return 'violet';
  return '';
}

function verdictLabel(v: VerdictClass): string {
  if (v === 'CONFIRMED_UNANIMOUS') return 'CONFIRMED 3/3 UNANIMOUS';
  if (v === 'CONFIRMED_SPEC_MAJORITY') return 'CONFIRMED SPEC MAJORITY';
  if (v === 'ORACLE_DISAGREEMENT') return 'ORACLE SPLIT';
  if (v === 'INVALID_CITATION') return 'INVALID CITATION';
  return v;
}

function EngineMatrix({
  outcomes,
  verdict
}: {
  outcomes: Record<EngineName, EngineOutcome>;
  verdict: VerdictClass;
}) {
  const isConfirmed = verdict === 'CONFIRMED_UNANIMOUS' || verdict === 'CONFIRMED_SPEC_MAJORITY';
  const engines: Array<{ key: EngineName; label: string; role: string }> = [
    { key: 'qjs', label: 'QuickJS-NG', role: 'TARGET' },
    { key: 'engine262', label: 'engine262', role: 'ECMA-262 SPEC' },
    { key: 'v8', label: 'Node (V8)', role: 'ORACLE' },
    { key: 'jsc', label: 'Bun (JSC)', role: 'ORACLE' }
  ];
  return (
    <div className="engine-grid">
      {engines.map(({ key, label, role }) => {
        const o = outcomes[key];
        const cls =
          isConfirmed && key === 'qjs'
            ? 'target-diverge'
            : isConfirmed && key !== 'qjs'
              ? 'oracle-agree'
              : '';
        return (
          <div key={key} className={`engine-cell ${cls}`}>
            <div className="engine-name">
              <span>
                {label} · {role}
              </span>
              <span>{o.durationMs}ms</span>
            </div>
            <div className="engine-out">{formatOutcome(o)}</div>
          </div>
        );
      })}
    </div>
  );
}

function FindingCard({ finding }: { finding: VerifiedFinding }) {
  const [liveResult, setLiveResult] = useState<{
    verdict: VerdictClass;
    verdictReason: string;
    outcomes: Record<EngineName, EngineOutcome>;
    executedAt: string;
  } | null>(null);
  const [running, setRunning] = useState(false);

  const activeOutcomes = liveResult?.outcomes ?? finding.outcomes;
  const activeVerdict = liveResult?.verdict ?? finding.verdict;
  const activeReason = liveResult?.verdictReason ?? finding.verdictReason;
  const isConfirmed =
    activeVerdict === 'CONFIRMED_UNANIMOUS' || activeVerdict === 'CONFIRMED_SPEC_MAJORITY';

  async function reexecute() {
    setRunning(true);
    try {
      const resp = await fetch('/api/reexecute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ probeJs: finding.probeJs, target: 'clean' })
      });
      const data = await resp.json();
      if (resp.ok) setLiveResult(data);
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className={`finding-card ${isConfirmed ? 'confirmed' : ''}`}>
      <div className="finding-header">
        <div>
          <div className="finding-title">{finding.title}</div>
          <div className="finding-meta">
            <span className={`pill ${verdictBadgeClass(activeVerdict)}`}>
              {verdictLabel(activeVerdict)}
            </span>
            {finding.novelty === 'CANDIDATE_NOVEL' && (
              <span className="pill cyan">CANDIDATE NOVEL</span>
            )}
            {finding.novelty === 'KNOWN_TEST262' && (
              <span className="pill amber">HELD-OUT TEST262 MATCH</span>
            )}
            <span>{finding.specClauseId}</span>
            <span>·</span>
            <span>
              {finding.implFile}:{finding.implLine}
            </span>
          </div>
        </div>
        <button className="btn primary" onClick={reexecute} disabled={running}>
          {running ? 'Running 4 Engines...' : 'Re-run 4 Engines Live'}
        </button>
      </div>

      <div className="finding-body">
        <p className="hypothesis">{finding.hypothesis}</p>

        <div className={`verdict-banner ${isConfirmed ? 'confirmed' : 'refuted'}`}>
          {liveResult ? '[LIVE RE-EXECUTED] ' : ''}
          {activeReason}
        </div>

        <EngineMatrix outcomes={activeOutcomes} verdict={activeVerdict} />

        <div className="code-panel">
          <div className="code-panel-head">
            <span>MINIMAL REPRO PROBE (synchronous JS — zero LLM assertions)</span>
            <span>sweep: {finding.sweepId}</span>
          </div>
          <pre className="code-pre wrap">{finding.probeJs}</pre>
        </div>

        <div className="dual-grid">
          <div className="code-panel">
            <div className="code-panel-head">
              <span>ECMA-262 SPEC CLAUSE — {finding.specClauseId}</span>
              <span>{finding.citation.clauseFound ? 'VERIFIED' : 'MISSING'}</span>
            </div>
            <pre className="code-pre">
              {finding.citation.specExcerpt || finding.specStepQuote}
            </pre>
          </div>
          <div className="code-panel">
            <div className="code-panel-head">
              <span>
                QUICKJS-NG C SOURCE — {finding.implFile}:{finding.implLine}
              </span>
              <span>
                {finding.citation.fileFound && finding.citation.lineInBounds
                  ? 'LINE VERIFIED'
                  : 'OUT OF BOUNDS'}
              </span>
            </div>
            <pre className="code-pre">
              {finding.citation.codeExcerpt || '(No source excerpt available)'}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}

function App() {
  const [artifact, setArtifact] = useState<RunArtifact | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'wild' | 'benchmark' | 'playground'>('wild');
  const [filter, setFilter] = useState<'confirmed' | 'novel' | 'all'>('confirmed');
  const [batchStatus, setBatchStatus] = useState<string | null>(null);
  const [batchRunning, setBatchRunning] = useState(false);

  // Playground state — defaults to the novel zero-day %TypedArray%.prototype.set silent data corruption bug found by Savant 1.4
  const [playCode, setPlayCode] = useState(
    `const ab = new ArrayBuffer(8);\nconst dst = new Uint16Array(ab);\nconst src = new Uint8Array(ab, 0, 4);\nsrc.set([1, 2, 3, 4]);\ndst.set(src);\nreturn [dst[0], dst[1], dst[2], dst[3]];`
  );
  const [playTarget, setPlayTarget] = useState<'clean' | 'mutant'>('clean');
  const [playRes, setPlayRes] = useState<{
    verdict: VerdictClass;
    verdictReason: string;
    outcomes: Record<EngineName, EngineOutcome>;
  } | null>(null);
  const [playRunning, setPlayRunning] = useState(false);

  useEffect(() => {
    fetch('/api/artifact')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setArtifact)
      .catch((e) => setError(e.message));
  }, []);

  async function verifyAllLive() {
    setBatchRunning(true);
    setBatchStatus(null);
    try {
      const resp = await fetch('/api/verify-all', { method: 'POST' });
      const data = await resp.json();
      setBatchStatus(
        `Live 4-engine re-execution complete: ${data.reproduced}/${data.total} confirmed findings reproduced deterministically.`
      );
    } finally {
      setBatchRunning(false);
    }
  }

  async function runPlayground() {
    setPlayRunning(true);
    try {
      const resp = await fetch('/api/reexecute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ probeJs: playCode, target: playTarget })
      });
      const data = await resp.json();
      if (resp.ok) setPlayRes(data);
    } finally {
      setPlayRunning(false);
    }
  }

  if (error) {
    return (
      <div className="shell">
        <h1>SCHISM</h1>
        <p style={{ color: '#f87171', marginTop: 12 }}>Failed to load run artifact: {error}</p>
      </div>
    );
  }

  if (!artifact) {
    return (
      <div className="shell">
        <p className="mono">Loading SCHISM forensic run artifact...</p>
      </div>
    );
  }

  const severityRank: Record<string, number> = { critical: 0, high: 1, medium: 2 };
  const confirmedWild = artifact.wildFindings
    .filter((f) => f.verdict === 'CONFIRMED_UNANIMOUS' || f.verdict === 'CONFIRMED_SPEC_MAJORITY')
    .sort((a, b) => {
      const novA = a.novelty === 'CANDIDATE_NOVEL' ? 0 : 1;
      const novB = b.novelty === 'CANDIDATE_NOVEL' ? 0 : 1;
      if (novA !== novB) return novA - novB;
      const sevDiff = (severityRank[a.severity] ?? 9) - (severityRank[b.severity] ?? 9);
      if (sevDiff !== 0) return sevDiff;
      return a.verdict === 'CONFIRMED_UNANIMOUS' ? -1 : 1;
    });
  const novelWild = confirmedWild.filter((f) => f.novelty === 'CANDIDATE_NOVEL');
  const visibleWild =
    filter === 'confirmed'
      ? confirmedWild
      : filter === 'novel'
        ? novelWild
        : artifact.wildFindings;

  const maxPromptTokens = artifact.usageRecords.reduce((m, r) => Math.max(m, r.promptTokens), 0);
  const maxCacheHitPct = artifact.usageRecords.reduce(
    (m, r) => Math.max(m, Math.round(r.cacheHitRatio * 100)),
    0
  );

  const fullArm = artifact.benchmarkArms.find((a) => a.arm === 'full_contextmax');
  const rag128Arm = artifact.benchmarkArms.find((a) => a.arm === 'bm25_128k');

  return (
    <div className="shell">
      <header className="topbar">
        <div>
          <div className="brand-row">
            <span className="brand-mark">§</span>
            <h1 className="brand-title">SCHISM</h1>
            <span className="pill cyan">subq-savant-1.4 · 4M Context</span>
            <span className="pill emerald">4-Engine Mechanical Oracle</span>
          </div>
          <p className="subtitle">
            Whole-Spec × Whole-Implementation Conformance Engine. Feeds the entire ECMA-262
            specification and the entire QuickJS-NG C runtime in one cached request — and
            mechanically proves every divergence across 4 local JS engines.
          </p>
          <div className="sha-strip">
            <span className="sha-chip">
              <strong>ecma262:</strong> {artifact.manifest.spec.commitSha.slice(0, 10)} (
              {artifact.manifest.spec.clauseCount.toLocaleString()} clauses)
            </span>
            <span className="sha-chip">
              <strong>quickjs-ng:</strong> {artifact.manifest.engine.commitSha.slice(0, 10)} (
              {artifact.manifest.engine.totalLines.toLocaleString()} LOC)
            </span>
            <span className="sha-chip">
              <strong>cache_key:</strong> {artifact.manifest.prefix.promptCacheKey}
            </span>
          </div>
        </div>
        <button className="btn primary" onClick={verifyAllLive} disabled={batchRunning}>
          {batchRunning ? 'Re-executing all...' : 'Verify All Confirmed Bugs Live'}
        </button>
      </header>

      {batchStatus && (
        <div className="verdict-banner refuted" style={{ marginBottom: 18 }}>
          {batchStatus}
        </div>
      )}

      <section className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">Single-Request Context</div>
          <div className="kpi-value">
            {maxPromptTokens > 0
              ? `${(maxPromptTokens / 1_000_000).toFixed(2)}M`
              : `${(artifact.manifest.prefix.estimatedTokensBpe / 1_000_000).toFixed(2)}M`}
          </div>
          <div className="kpi-sub">
            {maxPromptTokens > 0
              ? `${maxPromptTokens.toLocaleString()} exact Savant tokens`
              : 'Estimated BPE tokens (1 prefix)'}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Prefix Cache Hit</div>
          <div className="kpi-value">{maxCacheHitPct}%</div>
          <div className="kpi-sub">
            {artifact.usageSummary.totalCachedTokens.toLocaleString()} cached tokens ($0.01/M)
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Wild Bugs Confirmed</div>
          <div className="kpi-value" style={{ color: '#f87171' }}>
            {confirmedWild.length}
          </div>
          <div className="kpi-sub">
            {novelWild.length} candidate novel · {confirmedWild.length - novelWild.length} held-out
            test262
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">ContextMax vs 128K RAG</div>
          <div className="kpi-value" style={{ color: '#34d399' }}>
            {fullArm ? `${fullArm.confirmedMutations}/${fullArm.totalMutations}` : 'Pending'}
          </div>
          <div className="kpi-sub">
            {rag128Arm
              ? `vs ${rag128Arm.confirmedMutations}/${rag128Arm.totalMutations} on 128K BM25 RAG`
              : `${Math.round((artifact.retrievalBlindnessSummary?.bm25RecallAt128k ?? 0) * 100)}% 128K chunk recall`}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Total Audit List Cost</div>
          <div className="kpi-value">${artifact.usageSummary.estimatedListUsd.toFixed(2)}</div>
          <div className="kpi-sub">
            {artifact.usageSummary.requests} Savant requests · 0 LLM-as-judge
          </div>
        </div>
      </section>

      <nav className="tabs">
        <button
          className={`tab-btn ${tab === 'wild' ? 'active' : ''}`}
          onClick={() => setTab('wild')}
        >
          Wild Conformance Findings ({confirmedWild.length} Confirmed)
        </button>
        <button
          className={`tab-btn ${tab === 'benchmark' ? 'active' : ''}`}
          onClick={() => setTab('benchmark')}
        >
          RAG vs ContextMax Benchmark ({artifact.mutationSuite.length} Silent Mutations)
        </button>
        <button
          className={`tab-btn ${tab === 'playground' ? 'active' : ''}`}
          onClick={() => setTab('playground')}
        >
          Live 4-Engine Oracle & TargetAdapter
        </button>
      </nav>

      {tab === 'wild' && (
        <div>
          <div className="toolbar">
            <div className="filter-group">
              <button
                className={`filter-pill ${filter === 'confirmed' ? 'active' : ''}`}
                onClick={() => setFilter('confirmed')}
              >
                Confirmed Only ({confirmedWild.length})
              </button>
              <button
                className={`filter-pill ${filter === 'novel' ? 'active' : ''}`}
                onClick={() => setFilter('novel')}
              >
                Candidate Novel ({novelWild.length})
              </button>
              <button
                className={`filter-pill ${filter === 'all' ? 'active' : ''}`}
                onClick={() => setFilter('all')}
              >
                All Candidates ({artifact.wildFindings.length})
              </button>
            </div>
            <div className="mono" style={{ fontSize: 12, color: '#94a3b8' }}>
              Every finding mechanically checked against QuickJS-NG, engine262, V8, and JSC
            </div>
          </div>

          <div className="finding-list">
            {visibleWild.map((f) => (
              <FindingCard key={f.id} finding={f} />
            ))}
            {visibleWild.length === 0 && (
              <div className="panel">
                <p style={{ color: '#cbd5e1' }}>No findings match this filter yet.</p>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'benchmark' && (
        <div>
          <div className="bench-grid">
            <div className="panel">
              <h2 className="panel-title">Contamination-Proof Seeded Mutation Recall</h2>
              <p className="panel-sub">
                12 comment-free, 1–3 line silent ECMA-262 mutations planted across 60K LOC of
                quickjs.c. Same model (subq-savant-1.4), same 4 chapter sweeps, zero hints.
              </p>
              {artifact.benchmarkArms.map((arm) => {
                const pct = Math.round((arm.confirmedMutations / Math.max(1, arm.totalMutations)) * 100);
                const isFull = arm.arm === 'full_contextmax';
                return (
                  <div key={arm.arm} className="bar-row">
                    <div className="bar-header">
                      <span className="bar-label">{arm.label}</span>
                      <span className="bar-stat">
                        {arm.confirmedMutations}/{arm.totalMutations} ({pct}%) · $
                        {arm.estimatedListUsd.toFixed(3)} · {(arm.wallClockMs / 1000).toFixed(1)}s
                      </span>
                    </div>
                    <div className="bar-track">
                      <div
                        className={`bar-fill ${isFull ? 'contextmax' : 'rag'}`}
                        style={{ width: `${Math.max(3, pct)}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="panel">
              <h2 className="panel-title">Why Retrieval Fails: Structural Blindness</h2>
              <p className="panel-sub">
                You cannot grep for a missing or swapped spec step. BM25 chunk recall across the 12
                silent mutation sites using chapter-level audit queries:
              </p>
              <div className="bar-row">
                <div className="bar-header">
                  <span className="bar-label">BM25 128K Window Recall</span>
                  <span className="bar-stat">
                    {Math.round((artifact.retrievalBlindnessSummary?.bm25RecallAt128k ?? 0) * 100)}%
                    of guilty chunks retrieved
                  </span>
                </div>
                <div className="bar-track">
                  <div
                    className="bar-fill rag"
                    style={{
                      width: `${Math.round(
                        (artifact.retrievalBlindnessSummary?.bm25RecallAt128k ?? 0) * 100
                      )}%`
                    }}
                  />
                </div>
              </div>
              <div className="bar-row">
                <div className="bar-header">
                  <span className="bar-label">BM25 384K Window Recall</span>
                  <span className="bar-stat">
                    {Math.round((artifact.retrievalBlindnessSummary?.bm25RecallAt384k ?? 0) * 100)}%
                    of guilty chunks retrieved
                  </span>
                </div>
                <div className="bar-track">
                  <div
                    className="bar-fill rag"
                    style={{
                      width: `${Math.round(
                        (artifact.retrievalBlindnessSummary?.bm25RecallAt384k ?? 0) * 100
                      )}%`
                    }}
                  />
                </div>
              </div>
              <div className="bar-row">
                <div className="bar-header">
                  <span className="bar-label">SCHISM Full ContextMax (~1.8M Cached)</span>
                  <span className="bar-stat">100% of spec + implementation visible</span>
                </div>
                <div className="bar-track">
                  <div className="bar-fill contextmax" style={{ width: '100%' }} />
                </div>
              </div>
            </div>
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Mutation</th>
                  <th>Subsystem</th>
                  <th>C Line</th>
                  <th>BM25 Rank</th>
                  <th>128K / 384K</th>
                  <th>Clean vs Mutant Oracle</th>
                  <th>Caught By</th>
                </tr>
              </thead>
              <tbody>
                {artifact.mutationSuite.map((m) => {
                  const caughtBy = artifact.benchmarkArms
                    .filter((a) => a.hitMutationIds.includes(m.id))
                    .map((a) => (a.arm === 'full_contextmax' ? 'ContextMax' : a.arm));
                  return (
                    <tr key={m.id}>
                      <td>
                        <div style={{ fontWeight: 700 }}>{m.name}</div>
                        <div className="mono" style={{ fontSize: 11, color: '#94a3b8' }}>
                          {m.specClauseId}
                        </div>
                      </td>
                      <td>{m.category}</td>
                      <td className="mono">
                        {m.file}:{m.line}
                      </td>
                      <td className="mono">
                        {m.bm25RankOfGuiltyChunk ? `#${m.bm25RankOfGuiltyChunk}` : 'Unranked'}
                      </td>
                      <td className="mono">
                        {m.in128kRagBudget ? 'YES' : 'MISS'} / {m.in384kRagBudget ? 'YES' : 'MISS'}
                      </td>
                      <td className="mono" style={{ fontSize: 11 }}>
                        <span style={{ color: '#34d399' }}>{m.cleanVerdict}</span> →{' '}
                        <span style={{ color: '#f87171' }}>{m.mutantVerdict}</span>
                      </td>
                      <td className="mono" style={{ fontSize: 11 }}>
                        {caughtBy.length > 0 ? (
                          caughtBy.map((tag) => (
                            <span
                              key={tag}
                              className={`pill ${tag === 'ContextMax' ? 'emerald' : 'amber'}`}
                              style={{ marginRight: 4 }}
                            >
                              {tag}
                            </span>
                          ))
                        ) : (
                          <span style={{ color: '#64748b' }}>—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'playground' && (
        <div className="dual-grid">
          <div className="panel">
            <h2 className="panel-title">Live 4-Engine Differential Oracle</h2>
            <p className="panel-sub">
              Execute any synchronous JS conformance probe against local QuickJS-NG, engine262, Node
              V8, and Bun JSC simultaneously.
            </p>
            <div style={{ display: 'flex', gap: 10, marginBottom: 12 }}>
              <button
                className={`filter-pill ${playTarget === 'clean' ? 'active' : ''}`}
                onClick={() => setPlayTarget('clean')}
              >
                Target: Clean quickjs-ng
              </button>
              <button
                className={`filter-pill ${playTarget === 'mutant' ? 'active' : ''}`}
                onClick={() => setPlayTarget('mutant')}
              >
                Target: 12-Mutation quickjs-ng
              </button>
              <button className="btn primary" onClick={runPlayground} disabled={playRunning}>
                {playRunning ? 'Executing...' : 'Run Probe Across 4 Engines'}
              </button>
            </div>
            <textarea
              className="textarea"
              value={playCode}
              onChange={(e) => setPlayCode(e.target.value)}
            />
            {playRes && (
              <div style={{ marginTop: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div
                  className={`verdict-banner ${
                    playRes.verdict.startsWith('CONFIRMED') ? 'confirmed' : 'refuted'
                  }`}
                >
                  [{verdictLabel(playRes.verdict)}] {playRes.verdictReason}
                </div>
                <EngineMatrix outcomes={playRes.outcomes} verdict={playRes.verdict} />
              </div>
            )}
          </div>

          <div className="panel">
            <h2 className="panel-title">Pluggable TargetAdapter Architecture</h2>
            <p className="panel-sub">
              ECMA-262 × QuickJS-NG is our zero-false-positive public proof case. Point SCHISM at
              any normative spec + implementation + deterministic oracle in ~30 lines of TypeScript:
            </p>
            <div className="code-panel">
              <div className="code-panel-head">
                <span>src/core/adapter.ts</span>
                <span>27 LOC interface</span>
              </div>
              <pre className="code-pre">{`export interface TargetAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly specName: string;
  readonly implName: string;

  prepare(): Promise<CorpusManifest>;
  loadPrefix(): Promise<string>;
  verifyCitation(f: CandidateFinding): Promise<CitationCheck>;
  executeProbe(probeJs: string): Promise<Record<EngineName, EngineOutcome>>;
  verifyFinding(f: CandidateFinding): Promise<VerifiedFinding>;
}

// Drop-in real-world enterprise targets:
//  • SQL: ISO SQL / PostgreSQL docs × SQLite / DuckDB / LibSQL
//  • Web/Security: RFC 9110–9114 + OAuth 2.1 × HTTP proxy / SDK
//  • Healthcare/Finance: FHIR / ISO 20022 × validator service
//  • Legacy Rewrites: COBOL/Java monolith × Go/Rust rewrite`}</pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
