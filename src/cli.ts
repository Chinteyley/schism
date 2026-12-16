#!/usr/bin/env bun
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BenchmarkArmId, RunArtifact } from './types.ts';
import { prepareCorpus } from './core/corpus.ts';
import { buildMutantQuickJs, verifyAllMutations } from './core/mutations.ts';
import { verifyCandidateFinding } from './core/oracle.ts';
import { LATEST_ARTIFACT_PATH, runFullPipeline } from './core/runner.ts';
import { generateAuditReport } from './core/report.ts';
import { startWebServer } from './web/server.ts';

function printHelp() {
  console.log(`
SCHISM — Whole-Spec × Whole-Implementation Conformance Engine (SubQ Savant 1.4, 4M Context)

Usage:
  bun run schism prepare                      Build pinned ECMA-262 + QuickJS-NG corpus & compile qjs
  bun run schism audit [--sweeps a,b]         Run live Savant 1.4 whole-context wild conformance sweeps
  bun run schism mutate-verify                Compile 12-mutation QuickJS & verify all silent mutations
  bun run schism benchmark [--arms a,b]       Run head-to-head RAG (128K/384K) vs ContextMax benchmark
  bun run schism full                         Run wild sweeps + full benchmark end-to-end
  bun run schism verify [artifact.json]       Independently re-execute every confirmed finding locally
  bun run schism report [artifact.json]       Generate grounded AUDIT_REPORT.md from run artifact
  bun run schism web [--port 4173]            Launch interactive forensic dashboard + live 4-engine oracle
`);
}

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? 'help';

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === 'prepare') {
    const force = args.includes('--force');
    const manifest = prepareCorpus({ force });
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }

  if (cmd === 'mutate-verify') {
    const force = args.includes('--force');
    buildMutantQuickJs({ force });
    const results = await verifyAllMutations();
    for (const r of results) {
      console.log(
        `${r.verified ? 'PASS' : 'FAIL'} ${r.id.padEnd(34)} L${String(r.line).padEnd(6)} clean=${r.cleanVerdict} mutant=${r.mutantVerdict}`
      );
    }
    const passed = results.filter((r) => r.verified).length;
    console.log(`\nVerified silent mutations: ${passed}/${results.length}`);
    if (passed !== results.length) process.exit(1);
    return;
  }

  if (cmd === 'audit' || cmd === 'benchmark' || cmd === 'full') {
    const sweepsArg = getFlag(args, '--sweeps');
    const armsArg = getFlag(args, '--arms');
    const effort = (getFlag(args, '--effort') as 'low' | 'high' | 'max' | undefined) ?? 'high';
    const sweepIds = sweepsArg ? sweepsArg.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const benchmarkArms = armsArg
      ? (armsArg.split(',').map((s) => s.trim()).filter(Boolean) as BenchmarkArmId[])
      : undefined;

    const artifact = await runFullPipeline({
      sweepIds,
      benchmarkArms,
      reasoningEffort: effort,
      skipWild: cmd === 'benchmark',
      skipBenchmark: cmd === 'audit',
      mergeExisting: args.includes('--merge')
    });

    const confirmed = artifact.wildFindings.filter(
      (f) => f.verdict === 'CONFIRMED_UNANIMOUS' || f.verdict === 'CONFIRMED_SPEC_MAJORITY'
    );
    console.log('\n=== SCHISM RUN SUMMARY ===');
    console.log(`Run ID:          ${artifact.runId}`);
    console.log(`Requests:        ${artifact.usageSummary.requests}`);
    console.log(`Prompt tokens:   ${artifact.usageSummary.totalPromptTokens.toLocaleString()}`);
    console.log(`Cached tokens:   ${artifact.usageSummary.totalCachedTokens.toLocaleString()} (${(artifact.usageSummary.avgCacheHitRatio * 100).toFixed(1)}%)`);
    console.log(`List cost est.:  $${artifact.usageSummary.estimatedListUsd.toFixed(4)}`);
    console.log(`Wild confirmed:  ${confirmed.length} / ${artifact.wildFindings.length}`);
    if (artifact.benchmarkArms.length > 0) {
      console.log('Benchmark arms:');
      for (const arm of artifact.benchmarkArms) {
        console.log(
          `  - ${arm.label}: ${arm.confirmedMutations}/${arm.totalMutations} mutations | $${arm.estimatedListUsd.toFixed(4)}`
        );
      }
    }
    console.log(`Saved artifact:  ${LATEST_ARTIFACT_PATH}`);
    return;
  }

  if (cmd === 'verify') {
    const targetPath = resolve(args[1] ?? LATEST_ARTIFACT_PATH);
    if (!existsSync(targetPath)) {
      console.error(`Artifact not found: ${targetPath}`);
      process.exit(1);
    }
    const artifact = JSON.parse(readFileSync(targetPath, 'utf8')) as RunArtifact;
    const confirmed = artifact.wildFindings.filter(
      (f) => f.verdict === 'CONFIRMED_UNANIMOUS' || f.verdict === 'CONFIRMED_SPEC_MAJORITY'
    );
    console.log(`Independently re-executing ${confirmed.length} confirmed findings across 4 local engines...\n`);
    let reproduced = 0;
    for (const f of confirmed) {
      const fresh = await verifyCandidateFinding(f);
      const ok =
        fresh.verdict === 'CONFIRMED_UNANIMOUS' || fresh.verdict === 'CONFIRMED_SPEC_MAJORITY';
      if (ok) reproduced++;
      console.log(`${ok ? 'REPRODUCED' : 'DRIFT     '} [${fresh.verdict}] ${f.title}`);
      console.log(
        `   qjs=${fresh.outcomes.qjs.status}:${fresh.outcomes.qjs.value ?? fresh.outcomes.qjs.errorName} | e262=${fresh.outcomes.engine262.status}:${fresh.outcomes.engine262.value ?? fresh.outcomes.engine262.errorName} | v8=${fresh.outcomes.v8.status}:${fresh.outcomes.v8.value ?? fresh.outcomes.v8.errorName} | jsc=${fresh.outcomes.jsc.status}:${fresh.outcomes.jsc.value ?? fresh.outcomes.jsc.errorName}`
      );
    }
    console.log(`\nReproducibility: ${reproduced}/${confirmed.length} confirmed findings reproduced deterministically.`);
    if (reproduced !== confirmed.length) process.exit(1);
    return;
  }

  if (cmd === 'report') {
    const targetPath = resolve(args[1] ?? LATEST_ARTIFACT_PATH);
    const out = generateAuditReport(targetPath);
    console.log(`Generated ${out}`);
    return;
  }

  if (cmd === 'web') {
    const port = Number(getFlag(args, '--port') ?? 4173);
    startWebServer(port);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

await main();
