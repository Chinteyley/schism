import type {
  CandidateFinding,
  CitationCheck,
  CorpusManifest,
  EngineName,
  EngineOutcome,
  VerifiedFinding
} from '../types.ts';

/**
 * Pluggable TargetAdapter contract.
 * ECMA-262 x quickjs-ng is the flagship zero-false-positive proof,
 * while any spec + implementation + mechanical oracle can implement this interface
 * (e.g., SQL engines, WebAssembly runtimes, HTTP/OAuth stacks, or legacy-to-rewrite migrations).
 */
export interface TargetAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly specName: string;
  readonly implName: string;

  prepare(): Promise<CorpusManifest>;
  loadPrefix(): Promise<string>;
  verifyCitation(finding: CandidateFinding): Promise<CitationCheck>;
  executeProbe(probeJs: string, targetBinaryOverride?: string): Promise<Record<EngineName, EngineOutcome>>;
  verifyFinding(finding: CandidateFinding, targetBinaryOverride?: string): Promise<VerifiedFinding>;
}
