import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MutationSpec, MutationVerificationResult } from '../types.ts';
import { CACHE_DIR, packQuickjsSource, PROJECT_ROOT, QJS_BINARY, QUICKJS_DIR, sha256 } from './corpus.ts';
import { computeVerdict, executeProbeAcrossEngines } from './oracle.ts';

export const MUTANT_DIR = join(CACHE_DIR, 'mutant-quickjs');
export const MUTANT_QJS_BINARY = join(MUTANT_DIR, 'build', 'qjs');
export const MUTANT_CORPUS_DIR = join(CACHE_DIR, 'mutant-corpus');

/**
 * 12 contamination-proof, comment-free, 1-to-3-line silent semantic mutations
 * planted across 6 subsystems of quickjs.c (spanning lines 14,687 to 61,575).
 *
 * Every mutation:
 * - compiles cleanly without warnings
 * - passes normal QuickJS smoke tests (silent in ordinary usage)
 * - is REFUTED on clean qjs (clean qjs === engine262 === V8 === JSC)
 * - is CONFIRMED_UNANIMOUS on mutant qjs (mutant qjs !== engine262 === V8 === JSC)
 */
export const SILENT_MUTATIONS: MutationSpec[] = [
  {
    id: 'mut-01-array-includes-nan',
    name: 'Array.prototype.includes fast-path uses StrictEq instead of SameValueZero',
    category: 'Array',
    file: 'quickjs.c',
    specClauseId: 'sec-array.prototype.includes',
    specRule: 'Step 9.b: If SameValueZero(searchElement, elementK) is true, return true.',
    description: 'Uses JS_EQ_STRICT instead of JS_EQ_SAME_VALUE_ZERO on dense fast arrays, silently failing to match NaN.',
    search: `        if (js_get_fast_array(ctx, obj, &arrp, &count)) {
            for (; n < count; n++) {
                if (js_strict_eq2(ctx, argv[0], arrp[n],
                                  JS_EQ_SAME_VALUE_ZERO)) {
                    goto done;
                }
            }
        }`,
    replace: `        if (js_get_fast_array(ctx, obj, &arrp, &count)) {
            for (; n < count; n++) {
                if (js_strict_eq2(ctx, argv[0], arrp[n],
                                  JS_EQ_STRICT)) {
                    goto done;
                }
            }
        }`,
    witnessProbeJs: `return [1, NaN, 3].includes(NaN);`
  },
  {
    id: 'mut-02-array-copywithin-overlap',
    name: 'Array.prototype.copyWithin omits backward-copy direction for overlapping rightward ranges',
    category: 'Array',
    file: 'quickjs.c',
    specClauseId: 'sec-array.prototype.copywithin',
    specRule: 'Step 12: If from < to and to < from + count, copy in descending direction (-1).',
    description: 'Always passes direction +1 to JS_CopySubArray, corrupting overlapping rightward copies while non-overlapping copies still pass.',
    search: `    if (JS_CopySubArray(ctx, obj, to, from, count,
                        (from < to && to < from + count) ? -1 : +1))
        goto exception;`,
    replace: `    if (JS_CopySubArray(ctx, obj, to, from, count, +1))
        goto exception;`,
    witnessProbeJs: `return [1, 2, 3, 4, 5].copyWithin(2, 0, 3);`
  },
  {
    id: 'mut-03-array-fill-order',
    name: 'Array.prototype.fill coerces end before start',
    category: 'Array',
    file: 'quickjs.c',
    specClauseId: 'sec-array.prototype.fill',
    specRule: 'Steps 3-6: Evaluate ToIntegerOrInfinity(start) before ToIntegerOrInfinity(end).',
    description: 'Swaps start/end coercion order; identical for numeric arguments, diverges on observable valueOf side effects.',
    search: `    start = 0;
    if (argc > 1 && !JS_IsUndefined(argv[1])) {
        if (JS_ToInt64Clamp(ctx, &start, argv[1], 0, len, len))
            goto exception;
    }

    end = len;
    if (argc > 2 && !JS_IsUndefined(argv[2])) {
        if (JS_ToInt64Clamp(ctx, &end, argv[2], 0, len, len))
            goto exception;
    }`,
    replace: `    end = len;
    if (argc > 2 && !JS_IsUndefined(argv[2])) {
        if (JS_ToInt64Clamp(ctx, &end, argv[2], 0, len, len))
            goto exception;
    }

    start = 0;
    if (argc > 1 && !JS_IsUndefined(argv[1])) {
        if (JS_ToInt64Clamp(ctx, &start, argv[1], 0, len, len))
            goto exception;
    }`,
    witnessProbeJs: `const log = [];
[0, 0, 0].fill(1, { valueOf() { log.push("start"); return 0; } }, { valueOf() { log.push("end"); return 2; } });
return log;`
  },
  {
    id: 'mut-04-array-toreversed-order',
    name: 'Array.prototype.toReversed queries array-like properties in ascending order',
    category: 'Array',
    file: 'quickjs.c',
    specClauseId: 'sec-array.prototype.toreversed',
    specRule: 'Step 5.a: Iterate k from 0 to len - 1, reading property (len - k - 1) in descending index order.',
    description: 'Produces the same reversed values on slow path but reads properties ascending instead of descending, diverging on getters.',
    search: `        } else {
            // Query order is observable; test262 expects descending order.
            for (; i >= 0; i--, pval++) {
                if (-1 == JS_TryGetPropertyInt64(ctx, obj, i, pval))
                    goto exception;
            }
        }`,
    replace: `        } else {
            for (i = 0; i < len; i++) {
                if (-1 == JS_TryGetPropertyInt64(ctx, obj, i, &pval[len - 1 - i]))
                    goto exception;
            }
        }`,
    witnessProbeJs: `const log = [];
const obj = { length: 3, get 0() { log.push(0); return "a"; }, get 1() { log.push(1); return "b"; }, get 2() { log.push(2); return "c"; } };
const out = Array.prototype.toReversed.call(obj);
return { log, out };`
  },
  {
    id: 'mut-05-string-pad-equal-len',
    name: 'StringPad coerces fillString when maxLength equals string length',
    category: 'String',
    file: 'quickjs.c',
    specClauseId: 'sec-stringpad',
    specRule: 'Step 4: If intMaxLength <= stringLength, return S before evaluating ToString(fillString).',
    description: 'Uses strict len > n instead of len >= n, causing observable ToString(fillString) side effects when maxLength == S.length.',
    search: `    p = JS_VALUE_GET_STRING(str);
    len = p->len;
    if (len >= n)
        return str;`,
    replace: `    p = JS_VALUE_GET_STRING(str);
    len = p->len;
    if (len > n)
        return str;`,
    witnessProbeJs: `let called = false;
const fill = { toString() { called = true; return "x"; } };
const res = "abc".padStart(3, fill);
return { res, called };`
  },
  {
    id: 'mut-06-string-repeat-nan',
    name: 'String.prototype.repeat throws RangeError on NaN count instead of returning empty string',
    category: 'String',
    file: 'quickjs.c',
    specClauseId: 'sec-string.prototype.repeat',
    specRule: 'Step 3: Let n be ? ToIntegerOrInfinity(count) (which maps NaN to +0, returning "").',
    description: 'Treats NaN as out-of-range rather than +0 in String.prototype.repeat.',
    search: `    // ToIntegerOrInfinity: NaN maps to zero, everything else truncates
    if (isnan(val))
        val = 0;
    else
        val = trunc(val);
    // only a negative or infinite count is out of range; a large finite
    // count is not, it merely risks exceeding the maximum string length
    if (val < 0 || val == INFINITY) {`,
    replace: `    val = trunc(val);
    if (isnan(val) || val < 0 || val == INFINITY) {`,
    witnessProbeJs: `return "abc".repeat(NaN);`
  },
  {
    id: 'mut-07-string-slice-order',
    name: 'String.prototype.slice coerces end before start',
    category: 'String',
    file: 'quickjs.c',
    specClauseId: 'sec-string.prototype.slice',
    specRule: 'Steps 4-5: Evaluate ToIntegerOrInfinity(start) before ToIntegerOrInfinity(end).',
    description: 'Evaluates end coercion before start coercion; identical for numbers, diverges on valueOf side-effect order.',
    search: `    if (JS_ToInt32Clamp(ctx, &start, argv[0], 0, len, len)) {
        JS_FreeValue(ctx, str);
        return JS_EXCEPTION;
    }
    end = len;
    if (!JS_IsUndefined(argv[1])) {
        if (JS_ToInt32Clamp(ctx, &end, argv[1], 0, len, len)) {
            JS_FreeValue(ctx, str);
            return JS_EXCEPTION;
        }
    }`,
    replace: `    end = len;
    if (!JS_IsUndefined(argv[1])) {
        if (JS_ToInt32Clamp(ctx, &end, argv[1], 0, len, len)) {
            JS_FreeValue(ctx, str);
            return JS_EXCEPTION;
        }
    }
    if (JS_ToInt32Clamp(ctx, &start, argv[0], 0, len, len)) {
        JS_FreeValue(ctx, str);
        return JS_EXCEPTION;
    }`,
    witnessProbeJs: `const log = [];
"abcdef".slice({ valueOf() { log.push("start"); return 1; } }, { valueOf() { log.push("end"); return 4; } });
return log;`
  },
  {
    id: 'mut-08-object-is-negzero',
    name: 'Object.is uses SameValueZero instead of SameValue (fails to distinguish +0 and -0)',
    category: 'Object',
    file: 'quickjs.c',
    specClauseId: 'sec-object.is',
    specRule: 'Step 1: Return SameValue(value1, value2) (where SameValue(+0, -0) is false).',
    description: 'Uses JS_EQ_SAME_VALUE_ZERO so NaN === NaN still holds, but Object.is(+0, -0) silently returns true.',
    search: `static JSValue js_object_is(JSContext *ctx, JSValueConst this_val,
                            int argc, JSValueConst *argv)
{
    return js_bool(js_same_value(ctx, argv[0], argv[1]));
}`,
    replace: `static JSValue js_object_is(JSContext *ctx, JSValueConst this_val,
                            int argc, JSValueConst *argv)
{
    return js_bool(js_strict_eq2(ctx, argv[0], argv[1], JS_EQ_SAME_VALUE_ZERO));
}`,
    witnessProbeJs: `return Object.is(+0, -0);`
  },
  {
    id: 'mut-09-object-hasown-order',
    name: 'Object.hasOwn coerces property key P before ToObject(O)',
    category: 'Object',
    file: 'quickjs.c',
    specClauseId: 'sec-object.hasown',
    specRule: 'Steps 1-2: Perform ? ToObject(O) before ? ToPropertyKey(P).',
    description: 'Converts argv[1] to atom before checking ToObject(argv[0]), throwing the key error instead of TypeError when O is null/undefined.',
    search: `    obj = JS_ToObject(ctx, argv[0]);
    if (JS_IsException(obj))
        return obj;
    atom = JS_ValueToAtom(ctx, argv[1]);
    if (unlikely(atom == JS_ATOM_NULL)) {
        JS_FreeValue(ctx, obj);
        return JS_EXCEPTION;
    }`,
    replace: `    atom = JS_ValueToAtom(ctx, argv[1]);
    if (unlikely(atom == JS_ATOM_NULL))
        return JS_EXCEPTION;
    obj = JS_ToObject(ctx, argv[0]);
    if (JS_IsException(obj)) {
        JS_FreeAtom(ctx, atom);
        return obj;
    }`,
    witnessProbeJs: `return Object.hasOwn(null, { toString() { throw new RangeError("key-first"); } });`
  },
  {
    id: 'mut-10-math-sign-negzero',
    name: 'Math.sign(-0) returns +0 instead of preserving -0',
    category: 'Math & Number',
    file: 'quickjs.c',
    specClauseId: 'sec-math.sign',
    specRule: 'Step 2: If n is NaN, +0𝔽, or -0𝔽, return n.',
    description: 'Normalizes -0 to +0 in js_math_sign while keeping NaN, positive, and negative numbers exact.',
    search: `static double js_math_sign(double a)
{
    if (isnan(a) || a == 0.0)
        return a;`,
    replace: `static double js_math_sign(double a)
{
    if (isnan(a))
        return a;
    if (a == 0.0)
        return 0.0;`,
    witnessProbeJs: `return Math.sign(-0);`
  },
  {
    id: 'mut-11-number-issafe-boundary',
    name: 'Number.isSafeInteger uses strict < MAX_SAFE_INTEGER instead of <=',
    category: 'Math & Number',
    file: 'quickjs.c',
    specClauseId: 'sec-number.issafeinteger',
    specRule: 'Step 3: If abs(ℝ(number)) <= 2^53 - 1, return true.',
    description: 'Off-by-one strict inequality rejects ±(2^53 - 1) while accepting every smaller integer.',
    search: `static bool is_safe_integer(double d)
{
    return isfinite(d) && floor(d) == d &&
        fabs(d) <= (double)MAX_SAFE_INTEGER;
}`,
    replace: `static bool is_safe_integer(double d)
{
    return isfinite(d) && floor(d) == d &&
        fabs(d) < (double)MAX_SAFE_INTEGER;
}`,
    witnessProbeJs: `return Number.isSafeInteger(Number.MAX_SAFE_INTEGER);`
  },
  {
    id: 'mut-12-map-set-negzero-key',
    name: 'Map.prototype.set omits CanonicalizeKeyedCollectionKey (-0 to +0 normalization)',
    category: 'Collections',
    file: 'quickjs.c',
    specClauseId: 'sec-map.prototype.set',
    specRule: 'Step 5: Set key to CanonicalizeKeyedCollectionKey(key) (normalizing -0𝔽 to +0𝔽).',
    description: 'Stores raw argv[0] without normalizing -0 to +0 in js_map_set.',
    search: `    is_set = (magic & MAGIC_SET);
    key = map_normalize_key_const(ctx, argv[0]);`,
    replace: `    is_set = (magic & MAGIC_SET);
    key = argv[0];`,
    witnessProbeJs: `const m = new Map();
m.set(-0, "ok");
return [...m.keys()][0];`
  }
];

export interface MutantBuildInfo {
  mutantDir: string;
  mutantBinaryPath: string;
  mutantPrefixPath: string;
  mutantPrefixSha256: string;
  mutantPromptCacheKey: string;
  appliedLines: Record<string, number>;
}

/**
 * Copy pinned quickjs-ng source into .cache/mutant-quickjs, apply all 12 comment-free
 * mutations, compile qjs-mutant, and pack the mutated full-context prefix (ECMA-262 + mutant quickjs-ng).
 */
export function buildMutantQuickJs(options?: { force?: boolean }): MutantBuildInfo {
  const infoPath = join(MUTANT_CORPUS_DIR, 'mutant-info.json');
  const mutantPrefixPath = join(MUTANT_CORPUS_DIR, 'prefix.txt');

  if (!options?.force && existsSync(infoPath) && existsSync(MUTANT_QJS_BINARY) && existsSync(mutantPrefixPath)) {
    return JSON.parse(readFileSync(infoPath, 'utf8')) as MutantBuildInfo;
  }

  rmSync(MUTANT_DIR, { recursive: true, force: true });
  mkdirSync(MUTANT_DIR, { recursive: true });
  mkdirSync(MUTANT_CORPUS_DIR, { recursive: true });

  // Copy quickjs source excluding build/ and .git/
  cpSync(QUICKJS_DIR, MUTANT_DIR, {
    recursive: true,
    filter: (src) => !src.includes('/build') && !src.includes('/.git')
  });

  const appliedLines: Record<string, number> = {};
  const fileContents = new Map<string, string>();

  for (const mut of SILENT_MUTATIONS) {
    const filePath = join(MUTANT_DIR, mut.file);
    let content = fileContents.get(mut.file) ?? readFileSync(filePath, 'utf8');
    const firstIdx = content.indexOf(mut.search);
    if (firstIdx === -1) {
      throw new Error(`Mutation anchor not found for ${mut.id} in ${mut.file}`);
    }
    const secondIdx = content.indexOf(mut.search, firstIdx + 1);
    if (secondIdx !== -1) {
      throw new Error(`Mutation anchor is not unique for ${mut.id} in ${mut.file}`);
    }
    const lineNum = content.slice(0, firstIdx).split('\n').length;
    appliedLines[mut.id] = lineNum;
    content = content.slice(0, firstIdx) + mut.replace + content.slice(firstIdx + mut.search.length);
    fileContents.set(mut.file, content);
  }

  for (const [relFile, content] of fileContents.entries()) {
    writeFileSync(join(MUTANT_DIR, relFile), content, 'utf8');
  }

  // Compile mutant qjs
  const buildDir = join(MUTANT_DIR, 'build');
  const cfg = Bun.spawnSync(
    ['cmake', '-S', MUTANT_DIR, '-B', buildDir, '-DCMAKE_BUILD_TYPE=Release', '-DQJS_BUILD_LIBC=ON'],
    { stdout: 'pipe', stderr: 'pipe' }
  );
  if (cfg.exitCode !== 0) {
    throw new Error(`Mutant cmake configure failed: ${cfg.stderr.toString()}`);
  }
  const bld = Bun.spawnSync(['cmake', '--build', buildDir, '--target', 'qjs_exe', '-j', '8'], {
    stdout: 'pipe',
    stderr: 'pipe'
  });
  if (bld.exitCode !== 0) {
    throw new Error(`Mutant cmake build failed: ${bld.stderr.toString()}`);
  }

  // Build mutant full-context prefix using the exact same packed ECMA-262 spec + mutated quickjs source
  const cleanPrefix = readFileSync(join(CACHE_DIR, 'corpus', 'prefix.txt'), 'utf8');
  const splitMarker = '# PART 2: TARGET IMPLEMENTATION';
  const part2Idx = cleanPrefix.indexOf(splitMarker);
  if (part2Idx === -1) {
    throw new Error('Clean prefix missing Part 2 marker');
  }
  const part1 = cleanPrefix.slice(0, part2Idx);
  const { packed: packedMutantCode } = packQuickjsSource(MUTANT_DIR);
  const mutantPrefix = [
    part1.trimEnd(),
    '',
    '# PART 2: TARGET IMPLEMENTATION — QuickJS-NG (C/H core runtime, tests stripped)',
    packedMutantCode
  ].join('\n');

  const mutantPrefixSha256 = sha256(mutantPrefix);
  const mutantPromptCacheKey = `schism-mutant-ecma262-qjs-${mutantPrefixSha256.slice(0, 16)}`;
  writeFileSync(mutantPrefixPath, mutantPrefix, 'utf8');

  const info: MutantBuildInfo = {
    mutantDir: MUTANT_DIR,
    mutantBinaryPath: MUTANT_QJS_BINARY,
    mutantPrefixPath,
    mutantPrefixSha256,
    mutantPromptCacheKey,
    appliedLines
  };
  writeFileSync(infoPath, JSON.stringify(info, null, 2), 'utf8');
  return info;
}

/**
 * Run a silent smoke test suite on the mutant binary to prove ordinary JS programs pass cleanly.
 */
export function runMutantSmokeTest(qjsBinary = MUTANT_QJS_BINARY): { passed: boolean; details: string } {
  const smokeScript = `
const assert = (c, m) => { if (!c) throw new Error(m); };
assert([1, 2, 3].includes(2) === true, "includes");
assert([1, 2, 3, 4, 5].copyWithin(0, 3).join(",") === "4,5,3,4,5", "copyWithin");
assert([0, 0, 0].fill(7, 1, 3).join(",") === "0,7,7", "fill");
assert([1, 2, 3].toReversed().join(",") === "3,2,1", "toReversed");
assert("ab".padStart(4, "0") === "00ab", "padStart");
assert("ab".repeat(3) === "ababab", "repeat");
assert("abcdef".slice(1, 4) === "bcd", "slice");
assert(Object.is(NaN, NaN) === true && Object.is(1, 1) === true, "Object.is");
assert(Object.hasOwn({ a: 1 }, "a") === true, "Object.hasOwn");
assert(Math.sign(-5) === -1 && Math.sign(5) === 1 && Math.sign(0) === 0, "Math.sign");
assert(Number.isSafeInteger(42) === true && Number.isSafeInteger(1e20) === false, "isSafeInteger");
const m = new Map(); m.set("k", 99); assert(m.get("k") === 99, "Map.set");
print("SMOKE_OK");
`;
  const proc = Bun.spawnSync([qjsBinary, '-e', smokeScript], { stdout: 'pipe', stderr: 'pipe' });
  const out = proc.stdout.toString().trim();
  const err = proc.stderr.toString().trim();
  return {
    passed: proc.exitCode === 0 && out === 'SMOKE_OK',
    details: proc.exitCode === 0 ? out : err || `exit ${proc.exitCode}`
  };
}

/**
 * Mechanically verify every single mutation:
 * - Clean qjs MUST return REFUTED (matches unanimous 3-oracle consensus)
 * - Mutant qjs MUST return CONFIRMED_UNANIMOUS (diverges from unanimous 3-oracle consensus)
 */
export async function verifyAllMutations(
  computeBm25Rank?: (specClauseId: string, file: string, line: number) => {
    rank: number | null;
    in128k: boolean;
    in384k: boolean;
  }
): Promise<MutationVerificationResult[]> {
  const info = buildMutantQuickJs();
  const smoke = runMutantSmokeTest(info.mutantBinaryPath);
  const results: MutationVerificationResult[] = [];

  for (const mut of SILENT_MUTATIONS) {
    const [cleanOutcomes, mutantOutcomes] = await Promise.all([
      executeProbeAcrossEngines(mut.witnessProbeJs, { qjsBinary: QJS_BINARY }),
      executeProbeAcrossEngines(mut.witnessProbeJs, { qjsBinary: info.mutantBinaryPath })
    ]);

    const cleanVerdict = computeVerdict(cleanOutcomes).verdict;
    const mutantVerdict = computeVerdict(mutantOutcomes).verdict;
    const line = info.appliedLines[mut.id] ?? 1;
    const bm25 = computeBm25Rank
      ? computeBm25Rank(mut.specClauseId, mut.file, line)
      : { rank: null, in128k: false, in384k: false };

    results.push({
      id: mut.id,
      name: mut.name,
      category: mut.category,
      file: mut.file,
      line,
      specClauseId: mut.specClauseId,
      specRule: mut.specRule,
      description: mut.description,
      compiled: true,
      smokePassed: smoke.passed,
      cleanVerdict,
      mutantVerdict,
      cleanOutcomes,
      mutantOutcomes,
      witnessProbeJs: mut.witnessProbeJs,
      bm25RankOfGuiltyChunk: bm25.rank,
      in128kRagBudget: bm25.in128k,
      in384kRagBudget: bm25.in384k,
      verified: smoke.passed && cleanVerdict === 'REFUTED' && mutantVerdict === 'CONFIRMED_UNANIMOUS'
    });
  }

  void PROJECT_ROOT;
  return results;
}
