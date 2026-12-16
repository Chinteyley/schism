import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ClauseEntry, CorpusManifest, SourceFileEntry } from '../types.ts';

export const PROJECT_ROOT = resolve(import.meta.dir, '../..');
export const CACHE_DIR = join(PROJECT_ROOT, '.cache');
export const UPSTREAM_DIR = join(CACHE_DIR, 'upstream');
export const CORPUS_DIR = join(CACHE_DIR, 'corpus');
export const ECMA262_DIR = join(UPSTREAM_DIR, 'ecma262');
export const QUICKJS_DIR = join(UPSTREAM_DIR, 'quickjs');
export const QJS_BINARY = join(QUICKJS_DIR, 'build', 'qjs');

/**
 * Core QuickJS-NG implementation files packed into the single Savant prefix.
 * Strictly excludes tests, test262, test262_errors.txt, fuzzers, and docs (anti-leakage boundary).
 */
export const QUICKJS_CORE_FILES = [
  'quickjs.c',
  'quickjs.h',
  'quickjs-atom.h',
  'quickjs-opcode.h',
  'quickjs-c-atomics.h',
  'libregexp.c',
  'libregexp.h',
  'libregexp-opcode.h',
  'libunicode.c',
  'libunicode.h',
  'libunicode-table.h',
  'dtoa.c',
  'dtoa.h',
  'cutils.h',
  'list.h',
  'builtin-array-fromasync.h',
  'builtin-iterator-zip.h',
  'builtin-iterator-zip-keyed.h',
  'quickjs-libc.c',
  'quickjs-libc.h'
] as const;

export const EXCLUDED_PATTERNS = [
  'tests/*',
  'test262/*',
  'test262_errors.txt',
  'test262*.conf',
  'run-test262.c',
  'api-test.c',
  'ctest.c',
  'fuzz.c',
  'lre-test.c',
  'Changelog',
  'docs/*'
];

export function sha256(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

function gitHead(repoDir: string): string {
  const proc = Bun.spawnSync(['git', '-C', repoDir, 'rev-parse', 'HEAD']);
  if (proc.exitCode !== 0) return 'unknown';
  return proc.stdout.toString().trim();
}

/**
 * Strip non-normative HTML chrome from tc39/ecma262 spec.html while preserving every
 * <emu-clause id="...">, section header, table, and <emu-alg> algorithm step verbatim.
 */
export function packEcma262Spec(rawHtml: string): {
  packed: string;
  clauses: ClauseEntry[];
} {
  // Remove HTML comments, <style>, <script>, and <pre class="metadata">
  const cleaned = rawHtml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<pre class="metadata">[\s\S]*?<\/pre>/gi, '');

  const clauseRegex = /<emu-clause\b[^>]*\bid="([^"]+)"[^>]*>/g;
  const rawLines = cleaned.split('\n');
  const outLines: string[] = [];
  const clauses: ClauseEntry[] = [];
  const stack: Array<{ id: string; title: string; startLine: number; startOffset: number }> = [];
  let charOffset = 0;

  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i]!;
    const openMatch = line.match(/<emu-clause\b[^>]*\bid="([^"]+)"[^>]*>/);
    if (openMatch) {
      const id = openMatch[1]!;
      // Peek ahead up to 3 lines for <h1>...</h1> title
      let title = id;
      for (let j = i; j <= Math.min(i + 3, rawLines.length - 1); j++) {
        const h1 = rawLines[j]!.match(/<h1[^>]*>([\s\S]*?)<\/h1>/);
        if (h1) {
          title = h1[1]!.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
          break;
        }
      }
      stack.push({ id, title, startLine: outLines.length + 1, startOffset: charOffset });
      outLines.push(`<<<CLAUSE id="${id}" title="${title}">>>`);
      charOffset += outLines[outLines.length - 1]!.length + 1;
      continue;
    }

    if (line.includes('</emu-clause>')) {
      const top = stack.pop();
      if (top) {
        const section = top.id.split('-').slice(0, 2).join('-');
        clauses.push({
          id: top.id,
          title: top.title,
          section,
          startLine: top.startLine,
          endLine: outLines.length,
          byteLength: Math.max(0, charOffset - top.startOffset)
        });
      }
      continue;
    }

    // Compact verbose HTML markup while preserving all spec identifiers, abstract ops, and steps
    line = line
      .replace(/<\/?(?:emu-alg|emu-note|emu-xref|emu-val|emu-const|emu-grammar|emu-production|emu-rhs|emu-t|emu-nt|p|ol|ul|li|h1|tr|td|th|table|thead|tbody|var|code|sub|sup|em|strong|a|span|div|figure|figcaption|dl|dt|dd)\b[^>]*>/gi, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#x201c;|&#x201d;/gi, '"')
      .replace(/&#x2018;|&#x2019;/gi, "'")
      .replace(/[ \t]+/g, ' ')
      .trim();

    if (line.length > 0) {
      outLines.push(line);
      charOffset += line.length + 1;
    }
  }

  // Close any unclosed top-level clauses cleanly
  while (stack.length > 0) {
    const top = stack.pop()!;
    clauses.push({
      id: top.id,
      title: top.title,
      section: top.id.split('-').slice(0, 2).join('-'),
      startLine: top.startLine,
      endLine: outLines.length,
      byteLength: Math.max(0, charOffset - top.startOffset)
    });
  }

  // Sort clauses by startLine for deterministic indexing
  clauses.sort((a, b) => a.startLine - b.startLine);

  // Sanity check that regex existed (avoid unused warning)
  void clauseRegex;

  return {
    packed: outLines.join('\n'),
    clauses
  };
}

export function packQuickjsSource(quickjsDir: string): {
  packed: string;
  files: SourceFileEntry[];
  totalBytes: number;
  totalLines: number;
} {
  const chunks: string[] = [];
  const files: SourceFileEntry[] = [];
  let totalBytes = 0;
  let totalLines = 0;

  for (const relName of QUICKJS_CORE_FILES) {
    const absPath = join(quickjsDir, relName);
    if (!existsSync(absPath)) continue;
    const raw = readFileSync(absPath, 'utf8');
    const lines = raw.split('\n');
    const bytes = Buffer.byteLength(raw, 'utf8');
    totalBytes += bytes;
    totalLines += lines.length;
    files.push({
      name: relName,
      bytes,
      lines: lines.length,
      sha256: sha256(raw)
    });

    chunks.push(`<<<FILE path="${relName}" lines="${lines.length}">>>`);
    // Number every 1st line concisely as `L123: code` so Savant emits exact verified line citations
    const numbered = lines.map((l, idx) => `${idx + 1}:${l}`).join('\n');
    chunks.push(numbered);
  }

  return {
    packed: chunks.join('\n'),
    files,
    totalBytes,
    totalLines
  };
}

export function ensureQuickjsBuilt(quickjsDir = QUICKJS_DIR): string {
  const buildDir = join(quickjsDir, 'build');
  const binPath = join(buildDir, 'qjs');
  if (existsSync(binPath)) return binPath;

  const cfg = Bun.spawnSync(
    ['cmake', '-S', quickjsDir, '-B', buildDir, '-DCMAKE_BUILD_TYPE=Release', '-DQJS_BUILD_LIBC=ON'],
    { stdout: 'pipe', stderr: 'pipe' }
  );
  if (cfg.exitCode !== 0) {
    throw new Error(`cmake configure failed: ${cfg.stderr.toString()}`);
  }
  const bld = Bun.spawnSync(['cmake', '--build', buildDir, '--target', 'qjs_exe', '-j', '8'], {
    stdout: 'pipe',
    stderr: 'pipe'
  });
  if (bld.exitCode !== 0) {
    throw new Error(`cmake build failed: ${bld.stderr.toString()}`);
  }
  return binPath;
}

export function prepareCorpus(options?: { force?: boolean }): CorpusManifest {
  mkdirSync(CORPUS_DIR, { recursive: true });
  const manifestPath = join(CORPUS_DIR, 'manifest.json');
  const prefixPath = join(CORPUS_DIR, 'prefix.txt');
  const clauseIndexPath = join(CORPUS_DIR, 'clauses.json');

  if (!options?.force && existsSync(manifestPath) && existsSync(prefixPath) && existsSync(clauseIndexPath)) {
    return JSON.parse(readFileSync(manifestPath, 'utf8')) as CorpusManifest;
  }

  if (!existsSync(join(ECMA262_DIR, 'spec.html'))) {
    throw new Error(`Missing tc39/ecma262 at ${ECMA262_DIR}. Clone tc39/ecma262 first.`);
  }
  if (!existsSync(join(QUICKJS_DIR, 'quickjs.c'))) {
    throw new Error(`Missing quickjs-ng at ${QUICKJS_DIR}. Clone quickjs-ng/quickjs first.`);
  }

  const qjsBinaryPath = ensureQuickjsBuilt(QUICKJS_DIR);
  const rawSpecPath = join(ECMA262_DIR, 'spec.html');
  const rawSpec = readFileSync(rawSpecPath, 'utf8');
  const rawSpecBytes = statSync(rawSpecPath).size;

  const { packed: packedSpec, clauses } = packEcma262Spec(rawSpec);
  const { packed: packedCode, files, totalBytes: engineBytes, totalLines: engineLines } =
    packQuickjsSource(QUICKJS_DIR);

  const prefix = [
    '# SCHISM DUAL-ARTIFACT CONFORMANCE CORPUS',
    '# PART 1: NORMATIVE SPECIFICATION — ECMA-262 (tc39/ecma262)',
    packedSpec,
    '',
    '# PART 2: TARGET IMPLEMENTATION — QuickJS-NG (quickjs-ng/quickjs, C/H core runtime, tests stripped)',
    packedCode
  ].join('\n');

  const prefixBytes = Buffer.byteLength(prefix, 'utf8');
  const prefixHash = sha256(prefix);
  // Conservative code+spec BPE estimate (~3.35 chars/token for mixed C + spec prose; actual tokens reported from Savant API usage)
  const estimatedTokensBpe = Math.round(prefix.length / 3.35);

  writeFileSync(prefixPath, prefix, 'utf8');
  writeFileSync(clauseIndexPath, JSON.stringify(clauses, null, 2), 'utf8');

  const manifest: CorpusManifest = {
    version: '1.0.0',
    generatedAt: new Date().toISOString(),
    spec: {
      repo: 'https://github.com/tc39/ecma262',
      commitSha: gitHead(ECMA262_DIR),
      rawBytes: rawSpecBytes,
      packedBytes: Buffer.byteLength(packedSpec, 'utf8'),
      clauseCount: clauses.length,
      lines: packedSpec.split('\n').length
    },
    engine: {
      repo: 'https://github.com/quickjs-ng/quickjs',
      commitSha: gitHead(QUICKJS_DIR),
      qjsBinaryPath,
      files,
      totalBytes: engineBytes,
      totalLines: engineLines,
      excludedPatterns: EXCLUDED_PATTERNS
    },
    prefix: {
      path: prefixPath,
      totalBytes: prefixBytes,
      totalChars: prefix.length,
      estimatedTokensBpe,
      tokenEstimateNote: 'Estimated at ~3.35 chars/token for C + spec prose; exact count recorded from subq-savant-1.4 usage.prompt_tokens on live runs.',
      sha256: prefixHash,
      promptCacheKey: `schism-ecma262-qjs-${prefixHash.slice(0, 16)}`
    }
  };

  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

export function loadClauseIndex(): Map<string, ClauseEntry> {
  const clauseIndexPath = join(CORPUS_DIR, 'clauses.json');
  if (!existsSync(clauseIndexPath)) prepareCorpus();
  const list = JSON.parse(readFileSync(clauseIndexPath, 'utf8')) as ClauseEntry[];
  const map = new Map<string, ClauseEntry>();
  for (const c of list) map.set(c.id, c);
  return map;
}

export function readSpecClauseExcerpt(clauseId: string, maxLines = 22): { found: boolean; title?: string; excerpt?: string } {
  const index = loadClauseIndex();
  const entry = index.get(clauseId);
  if (!entry) return { found: false };
  const prefix = readFileSync(join(CORPUS_DIR, 'prefix.txt'), 'utf8');
  const lines = prefix.split('\n');
  // Prefix has 2 header lines before packedSpec starts
  const startIdx = Math.max(0, entry.startLine + 1);
  const endIdx = Math.min(lines.length, startIdx + maxLines, entry.endLine + 2);
  return {
    found: true,
    title: entry.title,
    excerpt: lines.slice(startIdx, endIdx).join('\n')
  };
}

export function readQuickjsExcerpt(file: string, line: number, radius = 8): { found: boolean; inBounds: boolean; excerpt?: string } {
  if (!(QUICKJS_CORE_FILES as readonly string[]).includes(file)) {
    return { found: false, inBounds: false };
  }
  const absPath = join(QUICKJS_DIR, file);
  if (!existsSync(absPath)) return { found: false, inBounds: false };
  const lines = readFileSync(absPath, 'utf8').split('\n');
  if (line < 1 || line > lines.length) {
    return { found: true, inBounds: false };
  }
  const from = Math.max(1, line - radius);
  const to = Math.min(lines.length, line + radius);
  const formatted = [];
  for (let i = from; i <= to; i++) {
    const marker = i === line ? '>>' : '  ';
    formatted.push(`${marker} ${String(i).padStart(5, ' ')} | ${lines[i - 1]}`);
  }
  return {
    found: true,
    inBounds: true,
    excerpt: formatted.join('\n')
  };
}

/**
 * Held-out post-hoc classifier against quickjs-ng's test262_errors.txt.
 * NEVER included in the Savant prompt — used strictly after oracle confirmation
 * to distinguish known test262 gaps from candidate unreported novel bugs.
 *
 * Matches strictly against the test262 file path (before the first ':'), never against
 * noisy error message words like "TypeError" or "ArrayBuffer".
 */
export function matchHeldOutTest262(specClauseId: string, _hypothesis: string): string[] {
  const errPath = join(QUICKJS_DIR, 'test262_errors.txt');
  if (!existsSync(errPath)) return [];
  const lines = readFileSync(errPath, 'utf8').split('\n').filter(Boolean);

  // Convert ECMA-262 clause ID like "sec-%typedarray%.prototype.with" or "sec-get-dataview.prototype.bytelength"
  // into normalized path tokens: ["typedarray", "prototype", "with"]
  const cleaned = specClauseId
    .toLowerCase()
    .replace(/^sec-(?:get-|set-)?/, '')
    .replace(/%/g, '');
  const parts = cleaned.split(/[.\-_/]+/).filter((p) => p.length >= 2);
  if (parts.length === 0) return [];

  const hits: string[] = [];
  for (const line of lines) {
    const filePath = (line.split(':')[0] ?? '').toLowerCase();
    const pathSegs = filePath.split(/[\/._-]+/);
    // Require exact multi-segment match (e.g. both "typedarray"+"with", or "dataview"+"bytelength", or "promise"+"try")
    if (parts.length >= 2) {
      const targetPath = parts.join('/');
      if (filePath.includes(targetPath)) {
        hits.push(line);
      } else {
        const specificParts = parts.filter((p) => !['prototype', 'object', 'objects', 'static', 'runtime', 'semantics'].includes(p));
        if (specificParts.length >= 2 && specificParts.every((p) => pathSegs.includes(p))) {
          hits.push(line);
        }
      }
    } else if (parts.length === 1 && parts[0]!.length >= 6 && pathSegs.includes(parts[0]!)) {
      hits.push(line);
    }
    if (hits.length >= 4) break;
  }
  return hits;
}
