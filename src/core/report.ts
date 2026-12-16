import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunArtifact } from '../types.ts';
import { PROJECT_ROOT } from './corpus.ts';
import { LATEST_ARTIFACT_PATH } from './runner.ts';

/**
 * Generate a human-readable, verifiable AUDIT_REPORT.md directly from data/latest-run.json
 * so every single token count, cache hit ratio, cost figure, and finding is 100% grounded.
 */
export function generateAuditReport(artifactPath = LATEST_ARTIFACT_PATH): string {
  if (!existsSync(artifactPath)) {
    throw new Error(`Artifact not found at ${artifactPath}`);
  }
  const art = JSON.parse(readFileSync(artifactPath, 'utf8')) as RunArtifact;
  const confirmed = art.wildFindings.filter(
    (f) => f.verdict === 'CONFIRMED_UNANIMOUS' || f.verdict === 'CONFIRMED_SPEC_MAJORITY'
  );
  const novel = confirmed.filter((f) => f.novelty === 'CANDIDATE_NOVEL');
  const maxPrompt = art.usageRecords.reduce((m, r) => Math.max(m, r.promptTokens), 0);
  const maxCacheHit = art.usageRecords.reduce((m, r) => Math.max(m, r.cacheHitRatio), 0);

  const lines: string[] = [
    '# SCHISM Live Audit Report',
    '',
    `- **Run ID:** \`${art.runId}\``,
    `- **Artifact SHA-256:** \`${art.artifactSha256 ?? 'unhashed'}\``,
    `- **Model:** \`subq-savant-1.4\` (4M context window)`,
    `- **ECMA-262 Commit:** \`${art.manifest.spec.commitSha}\` (${art.manifest.spec.clauseCount.toLocaleString()} clauses)`,
    `- **QuickJS-NG Commit:** \`${art.manifest.engine.commitSha}\` (${art.manifest.engine.totalLines.toLocaleString()} LOC across ${art.manifest.engine.files.length} C/H files)`,
    `- **Prefix Cache Key:** \`${art.manifest.prefix.promptCacheKey}\``,
    '',
    '## Live SubQ Savant 1.4 Telemetry',
    '',
    '| Metric | Measured Value |',
    '| --- | --- |',
    `| Peak single-request prompt tokens | **${maxPrompt.toLocaleString()}** |`,
    `| Total Savant requests | ${art.usageSummary.requests} |`,
    `| Total prompt tokens sent | ${art.usageSummary.totalPromptTokens.toLocaleString()} |`,
    `| Total cached tokens served | ${art.usageSummary.totalCachedTokens.toLocaleString()} |`,
    `| Peak prefix cache hit ratio | **${(maxCacheHit * 100).toFixed(1)}%** |`,
    `| Total completion tokens (incl. reasoning) | ${art.usageSummary.totalCompletionTokens.toLocaleString()} (${art.usageSummary.totalReasoningTokens.toLocaleString()} reasoning) |`,
    `| Estimated list cost ($0.10/M uncached, $0.01/M cached, $0.50/M out) | **$${art.usageSummary.estimatedListUsd.toFixed(4)}** |`,
    ''
  ];

  if (art.benchmarkArms.length > 0) {
    lines.push('## Head-to-Head Benchmark: BM25 RAG vs SCHISM ContextMax (12 Silent Mutations)', '');
    lines.push('| Condition | Context Cap | Mutations Caught | Recall | Prompt Tokens | Cached Tokens | List Cost | Wall Clock |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const arm of art.benchmarkArms) {
      const pct = ((arm.confirmedMutations / Math.max(1, arm.totalMutations)) * 100).toFixed(1);
      lines.push(
        `| ${arm.label} | ${(arm.contextTokenCap / 1000).toLocaleString()}K | **${arm.confirmedMutations}/${arm.totalMutations}** | **${pct}%** | ${arm.totalPromptTokens.toLocaleString()} | ${arm.totalCachedTokens.toLocaleString()} | $${arm.estimatedListUsd.toFixed(4)} | ${(arm.wallClockMs / 1000).toFixed(1)}s |`
      );
    }
    lines.push('');
  }

  lines.push(
    `## Mechanically Confirmed Wild Divergences (${confirmed.length} confirmed · ${novel.length} candidate novel)`,
    ''
  );
  if (confirmed.length === 0) {
    lines.push('_No confirmed wild findings in this artifact._', '');
  } else {
    for (const f of confirmed) {
      lines.push(`### ${f.title}`);
      lines.push(
        `- **Verdict:** \`${f.verdict}\` · **Novelty:** \`${f.novelty}\` · **Spec:** \`${f.specClauseId}\` · **Code:** \`${f.implFile}:${f.implLine}\``
      );
      lines.push(`- **Oracle Proof:** ${f.verdictReason}`);
      lines.push(`- **Hypothesis:** ${f.hypothesis}`);
      lines.push('```js', f.probeJs, '```', '');
    }
  }

  const outPath = join(PROJECT_ROOT, 'AUDIT_REPORT.md');
  writeFileSync(outPath, lines.join('\n'), 'utf8');
  return outPath;
}
