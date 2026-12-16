import { z } from 'zod';
import type { CandidateFinding, SavantUsage, VerifiedFinding } from '../types.ts';
import { verifyCandidateFinding } from './oracle.ts';
import { callSavant, extractJsonPayload } from './savant.ts';

export interface SweepPlan {
  id: string;
  name: string;
  focus: string;
  specHints: string;
  implHints: string;
}

/**
 * 6 targeted whole-spec x whole-implementation conformance sweeps over the SINGLE
 * ~1.8M-token cached prefix. Every sweep gets the entire ECMA-262 spec AND the entire
 * QuickJS-NG C codebase simultaneously — zero chunking, zero retrieval blindness.
 */
export const WILD_SWEEP_PLANS: SweepPlan[] = [
  {
    id: 'typedarray-rab',
    name: 'TypedArray, DataView & Resizable ArrayBuffers',
    focus:
      'Audit TypedArray, DataView, ArrayBuffer, and ResizableArrayBuffer / GrowableSharedArrayBuffer operations for subtle spec deviations: out-of-bounds tracking after buffer resize/detach during user-callback coercion (valueOf/Symbol.toPrimitive/getter), order of validation vs coercion in .with/.set/.slice/.sort/.copyWithin/.subarray, DataView byteLength/byteOffset on resized buffers, and BigInt64Array edge cases.',
    specHints: 'sec-typedarray-objects, sec-arraybuffer-objects, sec-dataview-objects, sec-get-%typedarray%.prototype-@@tostringtag',
    implHints: 'quickjs.c (js_typed_array_*, js_dataview_*, js_array_buffer_*)'
  },
  {
    id: 'proxy-object-reflect',
    name: 'Proxy Invariants, Reflect & Object Operations',
    focus:
      'Audit Proxy traps, Reflect methods, Object.defineProperty / defineProperties / assign / freeze / seal / fromEntries / groupBy, and ordinary internal methods ([[GetOwnProperty]], [[DefineOwnProperty]], [[OwnPropertyKeys]], [[Set]], [[Delete]], [[PreventExtensions]]) for invariant checks, trap invocation order, ToPropertyKey order, and side-effect ordering.',
    specHints: 'sec-proxy-object-internal-methods-and-internal-slots, sec-reflect-object, sec-object-objects',
    implHints: 'quickjs.c (js_proxy_*, JS_DefineProperty*, JS_GetOwnProperty*, JS_OrdinaryIsInstanceOf)'
  },
  {
    id: 'regexp-unicode-string',
    name: 'RegExp, Unicode & String Built-ins',
    focus:
      'Audit RegExp compilation, flags (v / unicodeSets, u, d, y, g, s, i), backreferences, lookbehind, case folding, RegExp.prototype[Symbol.match/replace/split/search], and String.prototype methods (replace, replaceAll, matchAll, split, isWellFormed, toWellFormed, normalize, locale-independent case mapping) where libregexp.c / libunicode.c / quickjs.c diverge from ECMA-262.',
    specHints: 'sec-regexp-regular-expression-objects, sec-string-objects, sec-patterns',
    implHints: 'libregexp.c, libunicode.c, quickjs.c (js_regexp_*, js_string_*)'
  },
  {
    id: 'iterators-promises-async',
    name: 'Iterator Helpers, Generators, Async & Promise',
    focus:
      'Audit synchronous/asynchronous Iterator Helpers (Iterator.prototype.map/filter/take/drop/flatMap/reduce/toArray/forEach/some/every/find, Iterator.from, Iterator.zip, Iterator.zipKeyed), Array.fromAsync, Promise.try / Promise.withResolvers / Promise.all / Promise.race, generator return/throw abrupt completion closing (IteratorClose), and destructuring iterator closing.',
    specHints: 'sec-iteration, sec-promise-objects, sec-generator-objects, sec-asyncgenerator-objects',
    implHints: 'quickjs.c, builtin-iterator-zip.h, builtin-iterator-zip-keyed.h, builtin-array-fromasync.h'
  },
  {
    id: 'collections-builtins',
    name: 'Collections (Map/Set), Array & JSON / Number / Date',
    focus:
      'Audit Set methods (union, intersection, difference, symmetricDifference, isSubsetOf, isSupersetOf, isDisjointFrom) with custom Set-like objects whose size/has/keys mutate the receiver or throw, Array.prototype methods (toSorted, toSpliced, toReversed, flat, flatMap, splice, sort, slice, concat with isConcatSpreadable), JSON.stringify / JSON.parse / JSON.rawJSON, Date parsing/setters, Number/Math/BigInt conversions.',
    specHints: 'sec-set-objects, sec-map-objects, sec-array-objects, sec-json-object, sec-date-objects, sec-number-objects',
    implHints: 'quickjs.c (js_set_*, js_map_*, js_array_*, js_json_*, js_date_*, js_number_*, dtoa.c)'
  },
  {
    id: 'syntax-eval-classes-scope',
    name: 'Syntax, Classes, Private Fields, Destructuring & Eval',
    focus:
      'Audit ECMAScript language semantics in parser/compiler/VM: class static blocks, private fields/methods/accessors and brand checks, super property access & evaluation order, eval direct vs indirect / strict mode / annex B, destructuring assignment evaluation order, for-in/for-of TDZ and iterator closing, template literals, and labeled statements / early errors.',
    specHints: 'sec-ecmascript-language-expressions, sec-ecmascript-language-statements-and-declarations, sec-ecmascript-language-functions-and-classes',
    implHints: 'quickjs.c (js_parse_*, JS_CallInternal, bytecode emitters)'
  }
];

export const SCHISM_SYSTEM_PROMPT = `You are SCHISM, a formal language-conformance auditor.
You have the ENTIRE normative ECMA-262 specification (Part 1, with <<<CLAUSE id="..." title="...">>> headers) and the ENTIRE QuickJS-NG C runtime source code (Part 2, with <<<FILE path="...">>> and 1-based line numbers) in your context simultaneously.

Your mission: find REAL, EXECUTABLE behavioral divergences where QuickJS-NG's C implementation violates a specific normative algorithm step in ECMA-262.

STRICT RULES:
1. Every finding MUST cite an exact <<<CLAUSE id="...">>> verbatim from Part 1 (e.g., "sec-%typedarray%.prototype.with") AND an exact file name and 1-based line number from Part 2 (e.g., implFile: "quickjs.c", implLine: 45123).
2. Every finding MUST include a self-contained, deterministic, SYNCHRONOUS JavaScript snippet in "probeJs" that RETURNS a value (or throws an Error) demonstrating the divergence.
   - Your "probeJs" is placed directly inside: (function() { <probeJs> })()
   - So MUST use "return ..." (or throw) synchronously! Do NOT use console.log/print, do NOT use async/await/setTimeout/Promise.then microtasks (the harness evaluates synchronously — if testing Promise.try or Promise.resolve synchronous return values/identities or synchronous throws, return a boolean/value synchronously!).
   - Do NOT rely on error message text (engines differ on message strings) — only return values, types, order-of-operations logs (e.g. an array of strings recording getter/coercion call order!), or which Error constructor is thrown (TypeError vs RangeError vs no throw).
   - Keep probes fast (<50ms, no huge loops or >1MB allocations).
3. Do NOT invent bugs or guess! Cross-check the exact C lines in Part 2 against the exact algorithm steps in Part 1 before emitting a finding.
4. Return ONLY valid JSON matching this exact schema (no markdown commentary outside the JSON block):
{
  "findings": [
    {
      "title": "Short crisp title of the spec violation",
      "specClauseId": "exact-clause-id-from-part-1",
      "specStepQuote": "Short verbatim quote of the violated ECMA-262 step",
      "implFile": "quickjs.c",
      "implLine": 12345,
      "implLineEnd": 12360,
      "hypothesis": "Precise 1-2 sentence explanation of how the C code violates the cited spec step",
      "probeJs": "const log = []; ... return log;",
      "severity": "high"
    }
  ]
}`;

const CandidateSchema = z.object({
  title: z.string().min(4).max(160),
  specClauseId: z.string().min(3).max(160),
  specStepQuote: z.string().min(3).max(500),
  implFile: z.string().min(3).max(100),
  implLine: z.number().int().positive(),
  implLineEnd: z.number().int().positive().optional(),
  hypothesis: z.string().min(8).max(800),
  probeJs: z.string().min(5).max(3000),
  severity: z.enum(['critical', 'high', 'medium']).default('high')
});

const SweepResponseSchema = z.object({
  findings: z.array(CandidateSchema)
});

export function parseCandidatesFromSavant(rawContent: string, sweepId: string): CandidateFinding[] {
  const parsed = extractJsonPayload<unknown>(rawContent);
  if (!parsed) return [];

  const normalized = Array.isArray(parsed) ? { findings: parsed } : parsed;
  const result = SweepResponseSchema.safeParse(normalized);
  if (!result.success) {
    // Fallback: salvage individually valid items if one item had a bad field
    const arr = (normalized as any)?.findings;
    if (!Array.isArray(arr)) return [];
    const salvaged: CandidateFinding[] = [];
    for (let i = 0; i < arr.length; i++) {
      const item = CandidateSchema.safeParse(arr[i]);
      if (item.success) {
        salvaged.push({
          ...item.data,
          id: `${sweepId}-${salvaged.length + 1}`,
          sweepId
        });
      }
    }
    return salvaged;
  }

  return result.data.findings.map((f, idx) => ({
    ...f,
    id: `${sweepId}-${idx + 1}`,
    sweepId
  }));
}

export async function runWildSweep(opts: {
  prefix: string;
  promptCacheKey: string;
  plan: SweepPlan;
  maxCandidates?: number;
  logPath?: string;
  reasoningEffort?: 'low' | 'high' | 'max';
  qjsBinary?: string;
}): Promise<{
  usage: SavantUsage;
  verified: VerifiedFinding[];
  rawCandidateCount: number;
}> {
  const maxCandidates = opts.maxCandidates ?? 8;
  const userSuffix = [
    `SWEEP TARGET: ${opts.plan.name} (sweepId: ${opts.plan.id})`,
    `FOCUS: ${opts.plan.focus}`,
    `SPEC AREAS TO CROSS-CHECK: ${opts.plan.specHints}`,
    `C IMPLEMENTATION AREAS TO CROSS-CHECK: ${opts.plan.implHints}`,
    '',
    `Inspect BOTH the ECMA-262 algorithm steps in Part 1 AND the exact C lines in Part 2.`,
    `Emit up to ${maxCandidates} HIGH-CONFIDENCE, distinct, mechanically executable conformance bugs where QuickJS-NG genuinely diverges from ECMA-262.`,
    `Be focused and concise: once you identify 5–6 rock-solid bugs, stop searching and immediately output the JSON.`,
    `Prefer bugs where QuickJS-NG returns a different value, logs a different side-effect order, or throws/fails-to-throw compared to ECMA-262.`,
    `Output ONLY valid JSON matching { "findings": [...] }.`
  ].join('\n');

  const res = await callSavant({
    systemPrompt: SCHISM_SYSTEM_PROMPT,
    cachedPrefix: opts.prefix,
    userSuffix,
    promptCacheKey: opts.promptCacheKey,
    reasoningEffort: opts.reasoningEffort ?? 'low',
    logPath: opts.logPath,
    label: `wild:${opts.plan.id}`
  });

  const candidates = parseCandidatesFromSavant(res.content, opts.plan.id);
  const verified: VerifiedFinding[] = [];

  for (const cand of candidates) {
    const v = await verifyCandidateFinding(cand, { qjsBinary: opts.qjsBinary });
    verified.push(v);
  }

  return {
    usage: res.usage,
    verified,
    rawCandidateCount: candidates.length
  };
}
