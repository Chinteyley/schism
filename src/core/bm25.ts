import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CORPUS_DIR, QUICKJS_CORE_FILES } from './corpus.ts';

export interface CorpusChunk {
  id: string;
  kind: 'spec' | 'code';
  source: string; // clauseId or filename
  startLine: number;
  endLine: number;
  text: string;
  estimatedTokens: number;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

/**
 * Deterministic BM25 index over chunked ECMA-262 clauses + chunked QuickJS-NG C windows
 * (~160 lines per C chunk, ~1 clause per spec chunk) — representing a realistic production
 * RAG baseline under 128K and 384K token budgets.
 */
export class Bm25CorpusIndex {
  readonly chunks: CorpusChunk[];
  private readonly docTermFreqs: Array<Map<string, number>>;
  private readonly docLengths: number[];
  private readonly avgDocLen: number;
  private readonly idf: Map<string, number>;

  constructor(chunks: CorpusChunk[]) {
    this.chunks = chunks;
    this.docTermFreqs = [];
    this.docLengths = [];
    const df = new Map<string, number>();

    let totalLen = 0;
    for (const chunk of chunks) {
      const tokens = tokenize(chunk.text);
      const tf = new Map<string, number>();
      for (const tok of tokens) {
        tf.set(tok, (tf.get(tok) ?? 0) + 1);
      }
      for (const uniqueTok of tf.keys()) {
        df.set(uniqueTok, (df.get(uniqueTok) ?? 0) + 1);
      }
      this.docTermFreqs.push(tf);
      this.docLengths.push(tokens.length);
      totalLen += tokens.length;
    }

    const N = Math.max(1, chunks.length);
    this.avgDocLen = totalLen / N;
    this.idf = new Map<string, number>();
    for (const [term, freq] of df.entries()) {
      this.idf.set(term, Math.log(1 + (N - freq + 0.5) / (freq + 0.5)));
    }
  }

  rank(query: string, kindFilter?: 'spec' | 'code'): Array<{ chunk: CorpusChunk; score: number }> {
    const qTokens = [...new Set(tokenize(query))];
    const k1 = 1.5;
    const b = 0.75;
    const scored: Array<{ chunk: CorpusChunk; score: number }> = [];

    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i]!;
      if (kindFilter && chunk.kind !== kindFilter) continue;
      const tfMap = this.docTermFreqs[i]!;
      const dl = this.docLengths[i]!;
      let score = 0;
      for (const tok of qTokens) {
        const tf = tfMap.get(tok);
        if (!tf) continue;
        const idf = this.idf.get(tok) ?? 0;
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * dl) / this.avgDocLen)));
      }
      if (score > 0) {
        scored.push({ chunk, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored;
  }

  /**
   * Build a RAG context capped at `tokenBudget` (splitting 45% spec chunks / 55% C code chunks)
   * for a given sweep query.
   */
  retrieveContext(query: string, tokenBudget: number): {
    text: string;
    estimatedTokens: number;
    selectedChunks: CorpusChunk[];
  } {
    const specBudget = Math.floor(tokenBudget * 0.45);
    const codeBudget = Math.floor(tokenBudget * 0.55);

    const specRanked = this.rank(query, 'spec');
    const codeRanked = this.rank(query, 'code');

    const selected: CorpusChunk[] = [];
    let specUsed = 0;
    for (const { chunk } of specRanked) {
      if (specUsed + chunk.estimatedTokens > specBudget) continue;
      selected.push(chunk);
      specUsed += chunk.estimatedTokens;
      if (specUsed >= specBudget * 0.96) break;
    }

    let codeUsed = 0;
    for (const { chunk } of codeRanked) {
      if (codeUsed + chunk.estimatedTokens > codeBudget) continue;
      selected.push(chunk);
      codeUsed += chunk.estimatedTokens;
      if (codeUsed >= codeBudget * 0.96) break;
    }

    const specText = selected
      .filter((c) => c.kind === 'spec')
      .map((c) => c.text)
      .join('\n\n');
    const codeText = selected
      .filter((c) => c.kind === 'code')
      .map((c) => `<<<FILE path="${c.source}" lines="${c.startLine}-${c.endLine}">>>\n${c.text}`)
      .join('\n\n');

    const text = [
      `# RETRIEVED RAG CONTEXT (BM25 Budget: ${tokenBudget.toLocaleString()} tokens)`,
      '# PART 1: RETRIEVED ECMA-262 CLAUSES',
      specText,
      '',
      '# PART 2: RETRIEVED QUICKJS-NG CODE CHUNKS',
      codeText
    ].join('\n');

    return {
      text,
      estimatedTokens: specUsed + codeUsed,
      selectedChunks: selected
    };
  }
}

export function buildBm25IndexFromDir(quickjsDir: string, codeChunkLines = 140): Bm25CorpusIndex {
  const chunks: CorpusChunk[] = [];

  // 1. Spec chunks: group packed spec by top-level/leaf clauses from prefix.txt
  const prefixText = readFileSync(join(CORPUS_DIR, 'prefix.txt'), 'utf8');
  const part2Idx = prefixText.indexOf('# PART 2: TARGET IMPLEMENTATION');
  const specText = part2Idx !== -1 ? prefixText.slice(0, part2Idx) : prefixText;
  const specLines = specText.split('\n');

  let curClauseId = 'spec-header';
  let curStart = 1;
  let curBuf: string[] = [];

  const flushSpec = (endLine: number) => {
    if (curBuf.length === 0) return;
    const text = curBuf.join('\n');
    if (text.length < 40) return;
    chunks.push({
      id: `spec:${curClauseId}:${curStart}`,
      kind: 'spec',
      source: curClauseId,
      startLine: curStart,
      endLine,
      text,
      estimatedTokens: Math.max(1, Math.round(text.length / 3.35))
    });
  };

  for (let i = 0; i < specLines.length; i++) {
    const line = specLines[i]!;
    const m = line.match(/^<<<CLAUSE id="([^"]+)"/);
    if (m) {
      flushSpec(i);
      curClauseId = m[1]!;
      curStart = i + 1;
      curBuf = [line];
    } else {
      curBuf.push(line);
      if (curBuf.length >= 200) {
        flushSpec(i + 1);
        curStart = i + 2;
        curBuf = [];
      }
    }
  }
  flushSpec(specLines.length);

  // 2. Code chunks: 140-line numbered windows over QuickJS core files
  for (const relFile of QUICKJS_CORE_FILES) {
    const abs = join(quickjsDir, relFile);
    let raw: string;
    try {
      raw = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const lines = raw.split('\n');
    for (let start = 0; start < lines.length; start += codeChunkLines) {
      const end = Math.min(lines.length, start + codeChunkLines);
      const numbered = [];
      for (let j = start; j < end; j++) {
        numbered.push(`${j + 1}:${lines[j]}`);
      }
      const text = numbered.join('\n');
      chunks.push({
        id: `code:${relFile}:${start + 1}-${end}`,
        kind: 'code',
        source: relFile,
        startLine: start + 1,
        endLine: end,
        text,
        estimatedTokens: Math.max(1, Math.round(text.length / 3.35))
      });
    }
  }

  return new Bm25CorpusIndex(chunks);
}
