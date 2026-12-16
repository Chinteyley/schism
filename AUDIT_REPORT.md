# SCHISM Live Audit Report

- **Run ID:** `schism-2026-12-16T09-23-12-802Z`
- **Artifact SHA-256:** `7ee0394fa46c046f1057869004e17f0c2d120d66ce98d0b1a6ab8ff758603a9a`
- **Model:** `subq-savant-1.4` (4M context window)
- **ECMA-262 Commit:** `7cff4afe1dd8ee44d877de8dd7e6853f71cf1fd1` (2,229 clauses)
- **QuickJS-NG Commit:** `6ec23107805f2bec02cd06d70eceee037c6095b9` (88,864 LOC across 20 C/H files)
- **Prefix Cache Key:** `schism-ecma262-qjs-fdf4db884b887ab9`

## Live SubQ Savant 1.4 Telemetry

| Metric | Measured Value |
| --- | --- |
| Peak single-request prompt tokens | **1,839,313** |
| Total Savant requests | 15 |
| Total prompt tokens sent | 14,849,966 |
| Total cached tokens served | 11,280,256 |
| Peak prefix cache hit ratio | **100.0%** |
| Total completion tokens (incl. reasoning) | 360,996 (346,283 reasoning) |
| Estimated list cost ($0.10/M uncached, $0.01/M cached, $0.50/M out) | **$0.6503** |

## Head-to-Head Benchmark: BM25 RAG vs SCHISM ContextMax (12 Silent Mutations)

| Condition | Context Cap | Mutations Caught | Recall | Prompt Tokens | Cached Tokens | List Cost | Wall Clock |
| --- | --- | --- | --- | --- | --- | --- | --- |
| BM25 RAG (128K cap) | 128K | **3/12** | **25.0%** | 496,050 | 245,888 | $0.0546 | 1186.6s |
| BM25 RAG (384K cap) | 384K | **7/12** | **58.3%** | 1,480,016 | 0 | $0.1838 | 1392.0s |
| SCHISM ContextMax (Full ~1.8M Cached) | 4,000K | **11/12** | **91.7%** | 7,356,027 | 5,516,672 | $0.2836 | 2990.4s |

## Mechanically Confirmed Wild Divergences (16 confirmed · 14 candidate novel)

### ArrayBuffer.prototype.maxByteLength returns the maximum length for a detached resizable buffer instead of +0
- **Verdict:** `CONFIRMED_UNANIMOUS` · **Novelty:** `CANDIDATE_NOVEL` · **Spec:** `sec-get-arraybuffer.prototype.maxbytelength` · **Code:** `quickjs.c:60841`
- **Oracle Proof:** Unanimous 3-oracle consensus (engine262 = V8 = JSC = value:0) vs QuickJS (value:16).
- **Hypothesis:** js_array_buffer_get_maxByteLength never tests the detached flag: for a resizable buffer it returns [[ArrayBufferMaxByteLength]] (e.g. 16) even after the buffer was detached by transfer(). The spec returns +0 for any detached ArrayBuffer.
```js
const ab = new ArrayBuffer(8, { maxByteLength: 16 }); ab.transfer(); return ab.maxByteLength;
```

### ArrayBuffer.prototype.resize coerces newLength before checking that the buffer is resizable
- **Verdict:** `CONFIRMED_UNANIMOUS` · **Novelty:** `CANDIDATE_NOVEL` · **Spec:** `sec-arraybuffer.prototype.resize` · **Code:** `quickjs.c:60083`
- **Oracle Proof:** Unanimous 3-oracle consensus (engine262 = V8 = JSC = value:false) vs QuickJS (value:true).
- **Hypothesis:** js_array_buffer_resize calls JS_ToInt64 (which runs user valueOf/Symbol.toPrimitive) before testing array_buffer_is_resizable. The spec requires the [[ArrayBufferMaxByteLength]] slot check first, so on a non-resizable buffer the argument must not be coerced at all.
```js
const ab = new ArrayBuffer(8); let coerced = false; try { ab.resize({ valueOf() { coerced = true; return 4; } }); } catch (e) {} return coerced;
```

### TypedArray constructor rejects an out-of-range byteOffset before coercing the length argument
- **Verdict:** `CONFIRMED_UNANIMOUS` · **Novelty:** `CANDIDATE_NOVEL` · **Spec:** `sec-initializetypedarrayfromarraybuffer` · **Code:** `quickjs.c:62293`
- **Oracle Proof:** Unanimous 3-oracle consensus (engine262 = V8 = JSC = value:true) vs QuickJS (value:false).
- **Hypothesis:** js_typed_array_constructor checks `offset > abuf->byte_length` (throwing RangeError) before it converts argv[2] with JS_ToIndex. ECMA-262 performs ToIndex(length) before the buffer byte length check, so an object length argument must be coerced (observable side effect) even when the offset is already invalid.
```js
const ab = new ArrayBuffer(8); let coerced = false; try { new Uint8Array(ab, 100, { valueOf() { coerced = true; return 0; } }); } catch (e) {} return coerced;
```

### %TypedArray%.prototype.set interleaves reads and writes when source and target share a buffer but have different element types
- **Verdict:** `CONFIRMED_UNANIMOUS` · **Novelty:** `CANDIDATE_NOVEL` · **Spec:** `sec-settypedarrayfromtypedarray` · **Code:** `quickjs.c:60502`
- **Oracle Proof:** Unanimous 3-oracle consensus (engine262 = V8 = JSC = value:[1,2,3,4]) vs QuickJS (value:[1,0,0,0]).
- **Hypothesis:** js_typed_array_set_internal only special-cases identical class ids (memmove); when the same ArrayBuffer is viewed with different element types it falls through to a loop that Gets element i and immediately Sets element i, so later reads observe earlier writes. The spec clones the source buffer first and then copies element by element.
```js
const ab = new ArrayBuffer(8); const dst = new Uint16Array(ab); const src = new Uint8Array(ab, 0, 4); src.set([1, 2, 3, 4]); dst.set(src); return [dst[0], dst[1], dst[2], dst[3]];
```

### ArrayBuffer.prototype.slice throws instead of copying the still-valid prefix when the source shrinks during species construction
- **Verdict:** `CONFIRMED_UNANIMOUS` · **Novelty:** `CANDIDATE_NOVEL` · **Spec:** `sec-arraybuffer.prototype.slice` · **Code:** `quickjs.c:60199`
- **Oracle Proof:** Unanimous 3-oracle consensus (engine262 = V8 = JSC = value:8) vs QuickJS (value:"TypeError").
- **Hypothesis:** After the species constructor has run (and possibly resized the source), js_array_buffer_slice tests `abuf->byte_length < start + new_len` and throws a TypeError. ECMA-262 instead recomputes currentLength, lets maxCount be currentLength - first, and copies min(newLen, maxCount) bytes when maxCount > 0.
```js
const ab = new ArrayBuffer(16, { maxByteLength: 16 }); new Uint8Array(ab).set([1,2,3,4,5,6,7,8]); class EvilAB extends ArrayBuffer { constructor(len) { super(len); ab.resize(4); } } ab.constructor = EvilAB; try { return ab.slice(0, 8).byteLength; } catch (e) { return e.constructor.name; }
```

### %TypedArray%.prototype.with coerces index and value before validating the receiver
- **Verdict:** `CONFIRMED_UNANIMOUS` · **Novelty:** `KNOWN_TEST262` · **Spec:** `sec-%typedarray%.prototype.with` · **Code:** `quickjs.c:60607`
- **Oracle Proof:** Unanimous 3-oracle consensus (engine262 = V8 = JSC = value:0) vs QuickJS (value:2).
- **Hypothesis:** js_typed_array_with uses get_typed_array (which only checks the class) and then coerces argv[0] and argv[1] before checking typed_array_is_oob. The spec calls ValidateTypedArray first, so for an out-of-bounds receiver it must throw TypeError without running any user coercion code.
```js
const ab = new ArrayBuffer(16, { maxByteLength: 16 }); const ta = new Uint8Array(ab, 0, 8); ab.resize(4); let count = 0; try { ta.with({ valueOf() { count++; return 0; } }, { valueOf() { count++; return 0; } }); } catch (e) {} return count;
```

### String.prototype.matchAll reads %Symbol.matchAll% before the IsRegExp/flags check
- **Verdict:** `CONFIRMED_UNANIMOUS` · **Novelty:** `CANDIDATE_NOVEL` · **Spec:** `sec-string.prototype.matchall` · **Code:** `quickjs.c:47935`
- **Oracle Proof:** Unanimous 3-oracle consensus (engine262 = V8 = JSC = value:["ok",["match","flags","matchAll"]]) vs QuickJS (value:["ok",["matchAll","match","flags"]]).
- **Hypothesis:** ECMA-262 first performs IsRegExp, reads `flags` and rejects non-global regexps, and only then does GetMethod(regexpOrPattern, %Symbol.matchAll%). js_string_match instead fetches %Symbol.matchAll% first (line 47935) and calls check_regexp_g_flag only afterwards, so the observable order of the `flags` and `[Symbol.matchAll]` gets is reversed.
```js
const log = [];
const obj = {
  get [Symbol.match]() { log.push("match"); return true; },
  get flags() { log.push("flags"); return "g"; },
  get [Symbol.matchAll]() { log.push("matchAll"); return function () { return "ok"; }; },
};
const r = "x".matchAll(obj);
return [r, log];
```

### RegExp.escape iterates UTF-16 code units, escaping surrogate pairs separately
- **Verdict:** `CONFIRMED_UNANIMOUS` · **Novelty:** `CANDIDATE_NOVEL` · **Spec:** `sec-regexp.escape` · **Code:** `quickjs.c:50057`
- **Oracle Proof:** Unanimous 3-oracle consensus (engine262 = V8 = JSC = value:[2,"😀"]) vs QuickJS (value:[12,"\\ud83d\\ude00"]).
- **Hypothesis:** The C loop runs over `p->len` code units (line 50057-50058) instead of code points, so both halves of a surrogate pair hit the is_surrogate branch at line 50082 and are emitted as \uXXXX escapes. ECMA-262 only escapes code points that have 'the same numeric value as a leading surrogate or trailing surrogate', i.e. unpaired surrogates; a paired astral code point must be returned unchanged by UTF16EncodeCodePoint.
```js
const s = RegExp.escape(String.fromCodePoint(0x1F600));
return [s.length, s];
```

### RegExp.prototype.test does not ToString its argument before RegExpExec
- **Verdict:** `CONFIRMED_UNANIMOUS` · **Novelty:** `CANDIDATE_NOVEL` · **Spec:** `sec-regexp.prototype.test` · **Code:** `quickjs.c:50452`
- **Oracle Proof:** Unanimous 3-oracle consensus (engine262 = V8 = JSC = value:"string") vs QuickJS (value:"number").
- **Hypothesis:** js_regexp_test passes argv[0] unconverted to JS_RegExpExec (line 50452), whereas ECMA-262 converts the argument with ToString before calling RegExpExec. When 'exec' is user code (here an own function), it therefore observes the raw Number 123 instead of the String "123".
```js
let seen;
const re = /x/;
re.exec = function (s) { seen = typeof s; return null; };
re.test(123);
return seen;
```

### String.prototype.match builds its RegExp with the RegExp constructor instead of RegExpCreate
- **Verdict:** `CONFIRMED_UNANIMOUS` · **Novelty:** `CANDIDATE_NOVEL` · **Spec:** `sec-string.prototype.match` · **Code:** `quickjs.c:47960`
- **Oracle Proof:** Unanimous 3-oracle consensus (engine262 = V8 = JSC = value:null) vs QuickJS (value:["x"]).
- **Hypothesis:** RegExpCreate is defined via RegExpInitialize, whose step 2 is ToString(pattern); for a RegExp object whose %Symbol.match% is null (so the matcher fast path is skipped) the pattern becomes "/x/". quickjs calls JS_CallConstructor(ctx->regexp_ctor, ...) at line 47960, and js_regexp_constructor (line 49749) copies the [[RegExpMatcher]] of a real RegExp even though IsRegExp returned false, so it matches "x" instead of "/x/".
```js
const re = /x/;
re[Symbol.match] = null;
return "x".match(re);
```

### Array.prototype.find/findIndex/findLast/findLastIndex pass the raw `this` value instead of ToObject(this) as the third callback argument
- **Verdict:** `CONFIRMED_UNANIMOUS` · **Novelty:** `CANDIDATE_NOVEL` · **Spec:** `sec-findviapredicate` · **Code:** `quickjs.c:44394`
- **Oracle Proof:** Unanimous 3-oracle consensus (engine262 = V8 = JSC = value:["object","object"]) vs QuickJS (value:["string","string"]).
- **Hypothesis:** js_array_find() converts the receiver with JS_ToObject() into `obj` but passes the original `this_val` (which may be a primitive, e.g. a string) as the third argument to the predicate. FindViaPredicate requires the object `obj` on which Get was performed, so for primitive receivers the callback observes a primitive instead of the wrapper object.
```js
const types = []; [].find.call('ab', function (v, i, o) { types.push(typeof o); return false; }); return types;
```

### Map/WeakMap.prototype.getOrInsertComputed deletes and re-appends an entry inserted by the callback instead of updating it in place
- **Verdict:** `CONFIRMED_SPEC_MAJORITY` · **Novelty:** `CANDIDATE_NOVEL` · **Spec:** `sec-map.prototype.getorinsertcomputed` · **Code:** `quickjs.c:54056`
- **Oracle Proof:** Spec oracle engine262 + JSC agree (value:[["x","a","y"],42]) while QuickJS returned value:[["x","y","a"],42].
- **Hypothesis:** After the callback runs, js_map_getOrInsert() finds an entry for the key and calls map_delete_record() on it, then map_add_record() appends a brand new record at the end of [[MapData]]. ECMA-262 step 8 requires updating the existing entry's [[Value]] in place, so the map's iteration order diverges when the callback inserted the key.
```js
const m = new Map([['x', 1]]); const v = m.getOrInsertComputed('a', function (k) { m.set('a', 5); m.set('y', 2); return 42; }); return [[...m.keys()], v];
```

### Array.from reads `items[Symbol.iterator]` twice (second read is the one actually used)
- **Verdict:** `CONFIRMED_UNANIMOUS` · **Novelty:** `CANDIDATE_NOVEL` · **Spec:** `sec-array.from` · **Code:** `quickjs.c:43513`
- **Oracle Proof:** Unanimous 3-oracle consensus (engine262 = V8 = JSC = value:[1,1]) vs QuickJS (value:[2,1]).
- **Hypothesis:** js_array_from first fetches Symbol.iterator merely to test for undefined, discards it, and then calls js_for_of_start()/JS_GetIterator(), which fetches Symbol.iterator a second time and uses that value. The spec fetches the method exactly once and calls the very method it fetched, so an accessor with side effects observes two gets and a different method may be invoked.
```js
let count = 0; const items = {}; Object.defineProperty(items, Symbol.iterator, { get() { count++; return function* () { yield 1; }; } }); const arr = Array.from(items); return [count, arr.length];
```

### Set.prototype.difference (other larger) builds the result through the Set constructor, invoking a user-modified Set.prototype.add
- **Verdict:** `CONFIRMED_UNANIMOUS` · **Novelty:** `CANDIDATE_NOVEL` · **Spec:** `sec-set.prototype.difference` · **Code:** `quickjs.c:54899`
- **Oracle Proof:** Unanimous 3-oracle consensus (engine262 = V8 = JSC = value:[[],[1,2]]) vs QuickJS (value:[[1,2],[1,2]]).
- **Hypothesis:** When the receiver is larger than `other`, js_set_difference creates the result with js_map_constructor(..., 1, &this_val, MAGIC_SET), which iterates the receiver and calls the (mutable) `add` method for each element before deleting the excluded ones. The specification creates OrdinaryObjectCreate(%Set.prototype%) and copies [[SetData]] directly, never calling `add`, so a patched add observes calls it must not.
```js
const origAdd = Set.prototype.add; const log = []; Set.prototype.add = function (v) { log.push(v); return origAdd.call(this, v); }; try { const s = new Set([1, 2]); log.length = 0; const other = { size: 1, has: () => false, keys: () => [][Symbol.iterator]() }; const r = s.difference(other); return [log, [...r]]; } finally { Set.prototype.add = origAdd; }
```

### Map.groupBy/Object.groupBy call the callback with the global object as thisArg instead of undefined
- **Verdict:** `CONFIRMED_UNANIMOUS` · **Novelty:** `CANDIDATE_NOVEL` · **Spec:** `sec-groupby` · **Code:** `quickjs.c:54221`
- **Oracle Proof:** Unanimous 3-oracle consensus (engine262 = V8 = JSC = value:true) vs QuickJS (value:false).
- **Hypothesis:** js_map_groupBy (and js_object_groupBy at line 42069) invoke the callback with ctx->global_obj as the this value. For strict-mode callbacks this is observable: `this` is the global object instead of undefined as required by GroupBy.
```js
const m = Map.groupBy([1], function () { 'use strict'; return this === undefined; }); return [...m.keys()][0];
```

### %TypedArray%.prototype.with leaves zero for indices past a buffer shrunk during value coercion instead of storing NaN from undefined
- **Verdict:** `CONFIRMED_UNANIMOUS` · **Novelty:** `KNOWN_TEST262` · **Spec:** `sec-%typedarray%.prototype.with` · **Code:** `quickjs.c:60626`
- **Oracle Proof:** Unanimous 3-oracle consensus (engine262 = V8 = JSC = value:[2,1,"NaN"]) vs QuickJS (value:[2,1,"0"]).
- **Hypothesis:** js_typed_array_with copies only min(originalLength, newLength) elements with memcpy into the freshly zero-initialized result, leaving the tail zero. The specification loops over the original `length`; for the tail TypedArrayGetElement returns undefined (invalid index) and TypedArraySetElement then stores ToNumber(undefined) = NaN. A Float64Array backed by a resizable buffer that is shrunk inside valueOf exposes the difference.
```js
const rab = new ArrayBuffer(16, { maxByteLength: 16 }); const ta = new Float64Array(rab); ta[0] = 5; ta[1] = 6; const r = ta.with(0, { valueOf() { rab.resize(8); return 1; } }); return [r.length, r[0], String(r[1])];
```
