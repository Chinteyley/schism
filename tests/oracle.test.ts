import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { CORPUS_DIR, prepareCorpus } from '../src/core/corpus.ts';
import { computeVerdict, verifyCandidateFinding } from '../src/core/oracle.ts';
import type { EngineName, EngineOutcome } from '../src/types.ts';

function mkOutcome(engine: EngineName, status: EngineOutcome['status'], value?: string, errorName?: string): EngineOutcome {
  return { engine, status, value, errorName, durationMs: 5 };
}

describe('SCHISM Corpus Anti-Leakage Boundary', () => {
  test('manifest excludes tests and test262_errors.txt from packed prefix', () => {
    const manifest = prepareCorpus();
    expect(manifest.spec.clauseCount).toBeGreaterThan(2000);
    expect(manifest.engine.files.every((f) => !f.name.includes('test'))).toBe(true);
    expect(manifest.engine.excludedPatterns).toContain('test262_errors.txt');

    const prefix = readFileSync(`${CORPUS_DIR}/prefix.txt`, 'utf8');
    expect(prefix.includes('<<<FILE path="test262')).toBe(false);
    expect(prefix.includes('Test262Error:')).toBe(false);
    expect(prefix.includes('<<<FILE path="quickjs.c"')).toBe(true);
    expect(prefix.includes('<<<CLAUSE id="sec-array.prototype.includes"')).toBe(true);
  });
});

describe('SCHISM Pure Verdict Gate (Zero LLM-as-Judge)', () => {
  test('confirms unanimous 3-oracle consensus against divergent qjs', () => {
    const res = computeVerdict({
      qjs: mkOutcome('qjs', 'value', '[9,0,0]'),
      engine262: mkOutcome('engine262', 'value', '[9,"NaN","NaN"]'),
      v8: mkOutcome('v8', 'value', '[9,"NaN","NaN"]'),
      jsc: mkOutcome('jsc', 'value', '[9,"NaN","NaN"]')
    });
    expect(res.verdict).toBe('CONFIRMED_UNANIMOUS');
  });

  test('never confirms when reference oracles split (ORACLE_DISAGREEMENT)', () => {
    const res = computeVerdict({
      qjs: mkOutcome('qjs', 'value', '1'),
      engine262: mkOutcome('engine262', 'value', '2'),
      v8: mkOutcome('v8', 'value', '3'),
      jsc: mkOutcome('jsc', 'value', '1')
    });
    expect(res.verdict).toBe('ORACLE_DISAGREEMENT');
  });

  test('refutes when qjs matches unanimous consensus', () => {
    const res = computeVerdict({
      qjs: mkOutcome('qjs', 'value', '3'),
      engine262: mkOutcome('engine262', 'value', '3'),
      v8: mkOutcome('v8', 'value', '3'),
      jsc: mkOutcome('jsc', 'value', '3')
    });
    expect(res.verdict).toBe('REFUTED');
  });
});

describe('SCHISM Live 4-Engine Differential Execution', () => {
  test('rejects hallucinated spec clause citations mechanically', async () => {
    const res = await verifyCandidateFinding({
      id: 'test-bad-cite',
      sweepId: 'test',
      title: 'Hallucinated clause',
      specClauseId: 'sec-does-not-exist-in-ecma262',
      specStepQuote: 'fake step',
      implFile: 'quickjs.c',
      implLine: 100,
      hypothesis: 'should be rejected',
      probeJs: 'return 1;',
      severity: 'medium'
    });
    expect(res.verdict).toBe('INVALID_CITATION');
    expect(res.citation.clauseFound).toBe(false);
  });

  test('live-verifies compliant probe as REFUTED and real divergence as CONFIRMED_UNANIMOUS', async () => {
    const clean = await verifyCandidateFinding({
      id: 'test-clean',
      sweepId: 'test',
      title: 'Array.prototype.at',
      specClauseId: 'sec-array.prototype.at',
      specStepQuote: 'Return Get(O, ToString(k))',
      implFile: 'quickjs.c',
      implLine: 43708,
      hypothesis: 'check compliant path',
      probeJs: 'return [10, 20, 30].at(-1);',
      severity: 'medium'
    });
    expect(clean.verdict).toBe('REFUTED');

    const bug = await verifyCandidateFinding({
      id: 'test-real-divergence',
      sweepId: 'test',
      title: 'Float64Array.prototype.with shrink divergence',
      specClauseId: 'sec-%typedarray%.prototype.with',
      specStepQuote: 'IsValidIntegerIndex check after coercion',
      implFile: 'quickjs.c',
      implLine: 60500,
      hypothesis: 'Shrink during index coercion fills 0 instead of NaN',
      probeJs:
        'const ab = new ArrayBuffer(24, { maxByteLength: 32 }); const ta = new Float64Array(ab); ta[0]=1; ta[1]=2; ta[2]=3; const out = ta.with({ valueOf(){ ab.resize(8); return 0; } }, 9); return Array.from(out);',
      severity: 'high'
    });
    expect(bug.verdict).toBe('CONFIRMED_UNANIMOUS');
  });
});
