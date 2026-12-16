import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CandidateFinding,
  EngineName,
  EngineOutcome,
  NoveltyClass,
  VerdictClass,
  VerifiedFinding
} from '../types.ts';
import {
  matchHeldOutTest262,
  PROJECT_ROOT,
  QJS_BINARY,
  readQuickjsExcerpt,
  readSpecClauseExcerpt
} from './corpus.ts';

const DEFAULT_TIMEOUT_MS = 3500;

/**
 * Shared JS harness injected into all 4 engines (qjs, engine262, node/V8, bun/JSC).
 * Wraps the candidate probe in an IIFE, captures return value OR thrown error constructor name,
 * and serializes into a deterministic canonical JSON envelope.
 * Never compares error message wording across engines — only status + canonicalValue or errorName.
 */
export function buildProbeWrapper(probeJs: string): string {
  // Encode probeJs safely as a JS string only for Function/eval fallback? No: embed inside an IIFE directly
  // so syntax errors are caught cleanly as syntax_error by the host engine.
  return `
(function __schism_run__() {
  function __canon(v, depth) {
    if (depth > 8) return '"[MaxDepth]"';
    if (v === undefined) return '"undefined"';
    if (v === null) return 'null';
    var t = typeof v;
    if (t === 'number') {
      if (Number.isNaN(v)) return '"NaN"';
      if (v === 0 && 1 / v < 0) return '"-0"';
      if (v === Infinity) return '"Infinity"';
      if (v === -Infinity) return '"-Infinity"';
      return JSON.stringify(v);
    }
    if (t === 'bigint') return JSON.stringify(v.toString() + 'n');
    if (t === 'boolean' || t === 'string') return JSON.stringify(v);
    if (t === 'symbol') return JSON.stringify(String(v));
    if (t === 'function') return '"[Function]"';
    if (Array.isArray(v)) {
      var arr = [];
      for (var i = 0; i < v.length; i++) {
        arr.push(i in v ? __canon(v[i], depth + 1) : '"<hole>"');
      }
      return '[' + arr.join(',') + ']';
    }
    if (ArrayBuffer.isView(v)) {
      var tag = Object.prototype.toString.call(v);
      if (v instanceof DataView) {
        var bytes = [];
        for (var j = 0; j < v.byteLength; j++) bytes.push(v.getUint8(j));
        return JSON.stringify({ __tag: tag, byteOffset: v.byteOffset, byteLength: v.byteLength, bytes: bytes });
      }
      var elems = [];
      for (var k = 0; k < v.length; k++) elems.push(__canon(v[k], depth + 1));
      return '{"__tag":' + JSON.stringify(tag) + ',"data":[' + elems.join(',') + ']}';
    }
    if (v instanceof RegExp) {
      return JSON.stringify({ __tag: 'RegExp', source: v.source, flags: v.flags });
    }
    if (v instanceof Date) {
      var ms = v.getTime();
      return JSON.stringify({ __tag: 'Date', time: Number.isNaN(ms) ? 'NaN' : ms });
    }
    if (v instanceof Map) {
      var entries = [];
      v.forEach(function(val, key) {
        entries.push('[' + __canon(key, depth + 1) + ',' + __canon(val, depth + 1) + ']');
      });
      return '{"__tag":"Map","entries":[' + entries.join(',') + ']}';
    }
    if (v instanceof Set) {
      var items = [];
      v.forEach(function(val) {
        items.push(__canon(val, depth + 1));
      });
      return '{"__tag":"Set","values":[' + items.join(',') + ']}';
    }
    try {
      var keys = Object.keys(v).sort();
      var parts = [];
      for (var m = 0; m < keys.length; m++) {
        parts.push(JSON.stringify(keys[m]) + ':' + __canon(v[keys[m]], depth + 1));
      }
      return '{' + parts.join(',') + '}';
    } catch (e) {
      return JSON.stringify(String(v));
    }
  }
  try {
    var __res = (function() {
${probeJs}
    })();
    return JSON.stringify({ status: 'value', value: __canon(__res, 0) });
  } catch (e) {
    var errName = (e && typeof e === 'object' && typeof e.name === 'string') ? e.name : typeof e;
    var errMsg = (e && typeof e === 'object' && typeof e.message === 'string') ? e.message.slice(0, 180) : String(e).slice(0, 180);
    return JSON.stringify({ status: 'throw', errorName: errName, errorMessage: errMsg });
  }
})()
`.trim();
}

const MARKER = '__SCHISM_OUT__:';

async function runSubprocess(
  cmd: string[],
  timeoutMs: number,
  stdinText?: string
): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; durationMs: number }> {
  const start = performance.now();
  const proc = Bun.spawn(cmd, {
    stdin: stdinText !== undefined ? new Response(stdinText) : 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      PATH: process.env.PATH ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME ?? '/tmp'
    }
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
  }, timeoutMs);

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited
  ]);
  clearTimeout(timer);

  return {
    stdout,
    stderr,
    exitCode,
    timedOut,
    durationMs: Math.round(performance.now() - start)
  };
}

function parseMarkedOutput(
  engine: EngineName,
  res: { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; durationMs: number }
): EngineOutcome {
  if (res.timedOut) {
    return {
      engine,
      status: 'timeout',
      errorMessage: `Timed out after ${res.durationMs}ms`,
      durationMs: res.durationMs,
      exitCode: res.exitCode
    };
  }

  const lines = res.stdout.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const idx = line.indexOf(MARKER);
    if (idx !== -1) {
      const jsonStr = line.slice(idx + MARKER.length).trim();
      try {
        const parsed = JSON.parse(jsonStr) as {
          status: 'value' | 'throw' | 'syntax_error';
          value?: string;
          errorName?: string;
          errorMessage?: string;
        };
        return {
          engine,
          status: parsed.status,
          value: parsed.value,
          errorName: parsed.errorName,
          errorMessage: parsed.errorMessage,
          durationMs: res.durationMs,
          exitCode: res.exitCode
        };
      } catch {
        // fall through
      }
    }
  }

  const combined = `${res.stderr}\n${res.stdout}`;
  if (/SyntaxError/i.test(combined)) {
    return {
      engine,
      status: 'syntax_error',
      errorName: 'SyntaxError',
      errorMessage: combined.trim().slice(0, 220),
      durationMs: res.durationMs,
      exitCode: res.exitCode
    };
  }

  return {
    engine,
    status: 'crash',
    errorName: 'Crash',
    errorMessage: combined.trim().slice(0, 220) || `Exited with code ${res.exitCode}`,
    durationMs: res.durationMs,
    exitCode: res.exitCode
  };
}

async function runOnQjs(wrapped: string, qjsBinary: string, timeoutMs: number): Promise<EngineOutcome> {
  if (!existsSync(qjsBinary)) {
    return {
      engine: 'qjs',
      status: 'crash',
      errorName: 'MissingBinary',
      errorMessage: `QuickJS binary not found at ${qjsBinary}`,
      durationMs: 0,
      exitCode: -1
    };
  }
  const script = `print(${JSON.stringify(MARKER)} + (${wrapped}));`;
  const res = await runSubprocess([qjsBinary, '-e', script], timeoutMs);
  return parseMarkedOutput('qjs', res);
}

async function runOnNodeV8(wrapped: string, timeoutMs: number): Promise<EngineOutcome> {
  const script = `console.log(${JSON.stringify(MARKER)} + (${wrapped}));`;
  const res = await runSubprocess(['node', '-e', script], timeoutMs);
  return parseMarkedOutput('v8', res);
}

async function runOnBunJsc(wrapped: string, timeoutMs: number): Promise<EngineOutcome> {
  const script = `console.log(${JSON.stringify(MARKER)} + (${wrapped}));`;
  const res = await runSubprocess(['bun', '-e', script], timeoutMs);
  return parseMarkedOutput('jsc', res);
}

const ENGINE262_WORKER = join(PROJECT_ROOT, 'src', 'core', 'engine262-worker.ts');

async function runOnEngine262(wrapped: string, timeoutMs: number): Promise<EngineOutcome> {
  // Run @engine262/engine262 in an isolated bun subprocess so infinite loops or unimplemented panics cannot affect the host
  const res = await runSubprocess(['bun', ENGINE262_WORKER], timeoutMs + 1500, wrapped);
  return parseMarkedOutput('engine262', res);
}

export async function executeProbeAcrossEngines(
  probeJs: string,
  options?: { qjsBinary?: string; timeoutMs?: number }
): Promise<Record<EngineName, EngineOutcome>> {
  const qjsBinary = options?.qjsBinary ?? QJS_BINARY;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const wrapped = buildProbeWrapper(probeJs);

  const [qjs, engine262, v8, jsc] = await Promise.all([
    runOnQjs(wrapped, qjsBinary, timeoutMs),
    runOnEngine262(wrapped, timeoutMs),
    runOnNodeV8(wrapped, timeoutMs),
    runOnBunJsc(wrapped, timeoutMs)
  ]);

  return { qjs, engine262, v8, jsc };
}

export function outcomeSignature(o: EngineOutcome): string {
  if (o.status === 'value') return `value:${o.value ?? ''}`;
  if (o.status === 'throw') return `throw:${o.errorName ?? 'Error'}`;
  if (o.status === 'syntax_error') return 'syntax_error';
  if (o.status === 'timeout') return 'timeout';
  return `crash:${o.exitCode ?? 'x'}`;
}

export function isCleanDecidable(o: EngineOutcome): boolean {
  return o.status === 'value' || o.status === 'throw';
}

/**
 * Pure deterministic verdict gate. Zero LLM involvement.
 *
 * - CONFIRMED_UNANIMOUS: engine262 === v8 === jsc (all clean) AND qjs !== engine262
 * - CONFIRMED_SPEC_MAJORITY: engine262 agrees with v8 OR jsc (clean) AND qjs !== engine262
 * - ORACLE_DISAGREEMENT: engine262 disagrees with both v8 and jsc (never counted as confirmed!)
 * - REFUTED: qjs === engine262 (when engine262 is clean) OR all 3 production/spec engines agree with qjs
 * - INCONCLUSIVE: syntax error across all engines, or engine262 failed/unimplemented while v8/jsc don't unanimously prove a bug
 */
export function computeVerdict(outcomes: Record<EngineName, EngineOutcome>): {
  verdict: VerdictClass;
  reason: string;
} {
  const sigQ = outcomeSignature(outcomes.qjs);
  const sigE = outcomeSignature(outcomes.engine262);
  const sigV = outcomeSignature(outcomes.v8);
  const sigJ = outcomeSignature(outcomes.jsc);

  // If all oracles syntax-errored, the probe itself is invalid JS
  if (
    outcomes.engine262.status === 'syntax_error' &&
    outcomes.v8.status === 'syntax_error' &&
    outcomes.jsc.status === 'syntax_error'
  ) {
    return { verdict: 'INCONCLUSIVE', reason: 'Probe failed to parse with SyntaxError across all reference engines.' };
  }

  // Case 1: engine262 is clean and unanimous with V8 and JSC
  if (isCleanDecidable(outcomes.engine262) && sigE === sigV && sigE === sigJ) {
    if (sigQ !== sigE) {
      return {
        verdict: 'CONFIRMED_UNANIMOUS',
        reason: `Unanimous 3-oracle consensus (engine262 = V8 = JSC = ${sigE}) vs QuickJS (${sigQ}).`
      };
    }
    return {
      verdict: 'REFUTED',
      reason: `QuickJS matches unanimous 3-oracle consensus (${sigE}).`
    };
  }

  // Case 2: engine262 is clean and agrees with either V8 or JSC (2-of-3 spec-backed majority)
  if (isCleanDecidable(outcomes.engine262) && (sigE === sigV || sigE === sigJ)) {
    const agreeing = sigE === sigV ? 'V8' : 'JSC';
    if (sigQ !== sigE) {
      return {
        verdict: 'CONFIRMED_SPEC_MAJORITY',
        reason: `Spec oracle engine262 + ${agreeing} agree (${sigE}) while QuickJS returned ${sigQ}.`
      };
    }
    return {
      verdict: 'REFUTED',
      reason: `QuickJS agrees with engine262 + ${agreeing} (${sigE}).`
    };
  }

  // Case 3: engine262 failed/timed out/crashed (e.g. newer TC39 stage feature), check if V8 === JSC !== qjs
  if (!isCleanDecidable(outcomes.engine262) && isCleanDecidable(outcomes.v8) && sigV === sigJ) {
    if (sigQ === sigV) {
      return {
        verdict: 'REFUTED',
        reason: `engine262 was ${outcomes.engine262.status}, and QuickJS matches V8 = JSC (${sigV}).`
      };
    }
    return {
      verdict: 'INCONCLUSIVE',
      reason: `V8 = JSC (${sigV}) differ from QuickJS (${sigQ}), but engine262 was ${outcomes.engine262.status} — held as inconclusive without spec oracle confirmation.`
    };
  }

  // Case 4: engine262 is clean but disagrees with BOTH V8 and JSC
  if (isCleanDecidable(outcomes.engine262) && sigE !== sigV && sigE !== sigJ) {
    return {
      verdict: 'ORACLE_DISAGREEMENT',
      reason: `Reference oracles disagree: engine262=${sigE}, V8=${sigV}, JSC=${sigJ}, QuickJS=${sigQ}.`
    };
  }

  return {
    verdict: 'INCONCLUSIVE',
    reason: `Non-decidable outcomes: engine262=${sigE}, V8=${sigV}, JSC=${sigJ}, QuickJS=${sigQ}.`
  };
}

export function verifyFindingSyncMetadata(finding: CandidateFinding) {
  const spec = readSpecClauseExcerpt(finding.specClauseId);
  const code = readQuickjsExcerpt(finding.implFile, finding.implLine);
  return {
    clauseFound: spec.found,
    clauseTitle: spec.title,
    specExcerpt: spec.excerpt,
    fileFound: code.found,
    lineInBounds: code.inBounds,
    codeExcerpt: code.excerpt
  };
}

export async function verifyCandidateFinding(
  finding: CandidateFinding,
  options?: { qjsBinary?: string; requireValidCitation?: boolean; matchedMutationId?: string }
): Promise<VerifiedFinding> {
  const citation = verifyFindingSyncMetadata(finding);
  const outcomes = await executeProbeAcrossEngines(finding.probeJs, { qjsBinary: options?.qjsBinary });

  let verdict: VerdictClass;
  let verdictReason: string;

  const requireCitation = options?.requireValidCitation ?? true;
  if (requireCitation && (!citation.clauseFound || !citation.fileFound || !citation.lineInBounds)) {
    verdict = 'INVALID_CITATION';
    const missing: string[] = [];
    if (!citation.clauseFound) missing.push(`spec clause "${finding.specClauseId}" not found in ECMA-262`);
    if (!citation.fileFound) missing.push(`file "${finding.implFile}" not in pinned QuickJS core corpus`);
    else if (!citation.lineInBounds) missing.push(`line ${finding.implLine} out of bounds in ${finding.implFile}`);
    verdictReason = `Rejected citation: ${missing.join('; ')}.`;
  } else {
    const computed = computeVerdict(outcomes);
    verdict = computed.verdict;
    verdictReason = computed.reason;
  }

  let novelty: NoveltyClass = 'UNCLASSIFIED';
  let matchedTest262: string[] | undefined;

  if (options?.matchedMutationId) {
    novelty = 'MUTATION_HIT';
  } else if (verdict === 'CONFIRMED_UNANIMOUS' || verdict === 'CONFIRMED_SPEC_MAJORITY') {
    const hits = matchHeldOutTest262(finding.specClauseId, `${finding.title} ${finding.hypothesis}`);
    if (hits.length > 0) {
      novelty = 'KNOWN_TEST262';
      matchedTest262 = hits;
    } else {
      novelty = 'CANDIDATE_NOVEL';
    }
  }

  return {
    ...finding,
    citation,
    outcomes,
    verdict,
    verdictReason,
    novelty,
    matchedTest262,
    matchedMutationId: options?.matchedMutationId,
    verifiedAt: new Date().toISOString()
  };
}
