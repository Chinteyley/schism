import { readFileSync } from 'node:fs';
import type {
  CandidateFinding,
  CitationCheck,
  CorpusManifest,
  EngineName,
  EngineOutcome,
  VerifiedFinding
} from '../types.ts';
import type { TargetAdapter } from './adapter.ts';
import { prepareCorpus } from './corpus.ts';
import {
  executeProbeAcrossEngines,
  verifyCandidateFinding,
  verifyFindingSyncMetadata
} from './oracle.ts';

/**
 * Flagship TargetAdapter: ECMA-262 (tc39/ecma262) x QuickJS-NG (quickjs-ng/quickjs).
 * Demonstrates zero-LLM-judge differential verification across 4 independent local engines
 * (qjs target vs engine262 + Node V8 + Bun JSC).
 */
export class Ecma262QuickJsAdapter implements TargetAdapter {
  readonly id = 'ecma262-quickjs';
  readonly displayName = 'ECMA-262 × QuickJS-NG';
  readonly specName = 'ECMA-262 (tc39/ecma262)';
  readonly implName = 'QuickJS-NG (C runtime)';

  private manifestCache: CorpusManifest | null = null;

  async prepare(): Promise<CorpusManifest> {
    this.manifestCache = prepareCorpus();
    return this.manifestCache;
  }

  async loadPrefix(): Promise<string> {
    const manifest = this.manifestCache ?? (await this.prepare());
    return readFileSync(manifest.prefix.path, 'utf8');
  }

  async verifyCitation(finding: CandidateFinding): Promise<CitationCheck> {
    return verifyFindingSyncMetadata(finding);
  }

  async executeProbe(
    probeJs: string,
    targetBinaryOverride?: string
  ): Promise<Record<EngineName, EngineOutcome>> {
    return executeProbeAcrossEngines(probeJs, { qjsBinary: targetBinaryOverride });
  }

  async verifyFinding(
    finding: CandidateFinding,
    targetBinaryOverride?: string
  ): Promise<VerifiedFinding> {
    return verifyCandidateFinding(finding, { qjsBinary: targetBinaryOverride });
  }
}
