import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { SavantUsage } from '../types.ts';

export interface SavantCallOptions {
  systemPrompt?: string;
  /** Large static prefix cached across turns via prompt_cache_key */
  cachedPrefix: string;
  /** Per-sweep query placed AFTER the identical cached prefix */
  userSuffix: string;
  promptCacheKey: string;
  reasoningEffort?: 'low' | 'high' | 'max';
  maxTokens?: number;
  logPath?: string;
  label?: string;
}

export interface SavantCallResult {
  content: string;
  reasoning: string | null;
  usage: SavantUsage;
  rawId?: string;
}

const DEFAULT_SUBQ_BASE = 'https://api.subq.ai/v1';
const DEFAULT_MODEL = 'subq-savant-1.4';

// Advertised SubQ Savant list rates (USD per 1M tokens)
const PRICE_UNCACHED_INPUT_PER_M = 0.10;
const PRICE_CACHED_INPUT_PER_M = 0.01;
const PRICE_OUTPUT_PER_M = 0.50;

export function resolveSubqApiKey(): {
  apiKey: string;
  provider: 'subq' | 'vercel-ai-gateway';
  baseUrl: string;
  model: string;
} {
  const keyFile = process.env.SUBQ_API_KEY_FILE;
  let subqKey = process.env.SUBQ_API_KEY?.trim() ?? '';
  if (!subqKey && keyFile && existsSync(keyFile)) {
    subqKey = readFileSync(keyFile, 'utf8').trim();
  }
  if (subqKey) {
    return {
      apiKey: subqKey,
      provider: 'subq',
      baseUrl: process.env.SUBQ_BASE_URL?.trim() || DEFAULT_SUBQ_BASE,
      model: process.env.SUBQ_MODEL?.trim() || DEFAULT_MODEL
    };
  }

  const gwKey = process.env.AI_GATEWAY_API_KEY?.trim() ?? '';
  if (gwKey) {
    return {
      apiKey: gwKey,
      provider: 'vercel-ai-gateway',
      baseUrl: 'https://ai-gateway.vercel.sh/v1',
      model: 'subq/subq-savant-1.4'
    };
  }

  throw new Error(
    'No SubQ API key found. Set SUBQ_API_KEY (or SUBQ_API_KEY_FILE) or AI_GATEWAY_API_KEY.'
  );
}

export function estimateSavantUsd(
  promptTokens: number,
  cachedTokens: number,
  completionTokens: number
): number {
  const uncached = Math.max(0, promptTokens - cachedTokens);
  const cost =
    (uncached / 1_000_000) * PRICE_UNCACHED_INPUT_PER_M +
    (cachedTokens / 1_000_000) * PRICE_CACHED_INPUT_PER_M +
    (completionTokens / 1_000_000) * PRICE_OUTPUT_PER_M;
  return Number(cost.toFixed(6));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface StreamChunk {
  id?: string;
  model?: string;
  choices?: Array<{
    delta?: { content?: string | null; reasoning?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

export async function callSavant(opts: SavantCallOptions): Promise<SavantCallResult> {
  const { apiKey, provider, baseUrl, model } = resolveSubqApiKey();
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;

  const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
  if (opts.systemPrompt) {
    messages.push({ role: 'system', content: opts.systemPrompt });
  }
  // Keep cachedPrefix as its own dedicated leading user message so every sweep shares a byte-identical prefix
  messages.push({ role: 'user', content: opts.cachedPrefix });
  messages.push({ role: 'user', content: opts.userSuffix });

  const body: Record<string, unknown> = {
    model,
    messages,
    prompt_cache_key: opts.promptCacheKey,
    reasoning_effort: opts.reasoningEffort ?? 'low',
    stream: true,
    stream_options: { include_usage: true }
  };
  if (opts.maxTokens !== undefined) {
    body.max_tokens = opts.maxTokens;
  }

  const maxAttempts = 6;
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const startedAt = performance.now();
    const controller = new AbortController();
    // 20-minute hard wall ceiling + 240s inactivity watchdog (reset on every streamed byte)
    const hardTimer = setTimeout(() => controller.abort(new Error('Hard ceiling 1200s exceeded')), 1_200_000);
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const resetStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => controller.abort(new Error('Stream stalled >240s')), 240_000);
    };
    resetStall();

    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        signal: controller.signal
      });

      if (resp.status === 429 || resp.status >= 500) {
        const text = await resp.text();
        clearTimeout(hardTimer);
        if (stallTimer) clearTimeout(stallTimer);
        const backoffMs = Math.min(70_000, 12_000 * attempt + Math.round(Math.random() * 5_000));
        console.error(
          `[savant:${opts.label ?? 'call'}] HTTP ${resp.status} (attempt ${attempt}/${maxAttempts}), retrying in ${Math.round(backoffMs / 1000)}s: ${text.slice(0, 200)}`
        );
        lastError = new Error(`HTTP ${resp.status}: ${text.slice(0, 300)}`);
        await sleep(backoffMs);
        continue;
      }

      if (!resp.ok) {
        const text = await resp.text();
        clearTimeout(hardTimer);
        if (stallTimer) clearTimeout(stallTimer);
        throw new Error(`SubQ API error HTTP ${resp.status}: ${text.slice(0, 500)}`);
      }

      const reader = resp.body?.getReader();
      if (!reader) {
        clearTimeout(hardTimer);
        if (stallTimer) clearTimeout(stallTimer);
        throw new Error('SubQ streaming response had no readable body');
      }

      const decoder = new TextDecoder();
      let buffer = '';
      let content = '';
      let reasoning = '';
      let rawId: string | undefined;
      let resolvedModel = model;
      let finishReason: string | null = null;
      let promptTokens = 0;
      let cachedTokens = 0;
      let completionTokens = 0;
      let reasoningTokens = 0;
      let firstTokenLogged = false;
      let chunkCount = 0;

      console.log(
        `[savant:${opts.label ?? 'call'}] HTTP ${resp.status} stream open (${Math.round(performance.now() - startedAt)}ms, payload=${(JSON.stringify(body).length / 1_048_576).toFixed(2)}MB)`
      );

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        resetStall();
        buffer += decoder.decode(value, { stream: true });

        let nlIdx: number;
        while ((nlIdx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nlIdx).trim();
          buffer = buffer.slice(nlIdx + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;

          try {
            const chunk = JSON.parse(payload) as StreamChunk;
            chunkCount++;
            if (!firstTokenLogged && (chunk.choices?.[0]?.delta?.content || chunk.choices?.[0]?.delta?.reasoning)) {
              firstTokenLogged = true;
              console.log(
                `[savant:${opts.label ?? 'call'}] TTFT=${((performance.now() - startedAt) / 1000).toFixed(1)}s`
              );
            }
            if (chunkCount % 600 === 0) {
              console.log(
                `[savant:${opts.label ?? 'call'}] streaming... chunks=${chunkCount} content=${content.length}B (${((performance.now() - startedAt) / 1000).toFixed(1)}s)`
              );
            }
            if (chunk.id) rawId = chunk.id;
            if (chunk.model) resolvedModel = chunk.model;
            const choice = chunk.choices?.[0];
            if (choice?.delta?.content) content += choice.delta.content;
            if (choice?.delta?.reasoning) reasoning += choice.delta.reasoning;
            if (choice?.finish_reason) finishReason = choice.finish_reason;
            if (chunk.usage) {
              promptTokens = chunk.usage.prompt_tokens ?? promptTokens;
              cachedTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? cachedTokens;
              completionTokens = chunk.usage.completion_tokens ?? completionTokens;
              reasoningTokens =
                chunk.usage.completion_tokens_details?.reasoning_tokens ?? reasoningTokens;
            }
          } catch {
            // ignore non-JSON keepalive lines
          }
        }
      }

      clearTimeout(hardTimer);
      if (stallTimer) clearTimeout(stallTimer);
      const latencyMs = Math.round(performance.now() - startedAt);
      const cacheHitRatio = promptTokens > 0 ? Number((cachedTokens / promptTokens).toFixed(4)) : 0;

      const usage: SavantUsage = {
        model: resolvedModel,
        provider,
        endpoint: 'chat.completions',
        requestId: rawId,
        promptCacheKey: opts.promptCacheKey,
        promptTokens,
        cachedTokens,
        completionTokens,
        reasoningTokens,
        cacheHitRatio,
        latencyMs,
        estimatedListUsd: estimateSavantUsd(promptTokens, cachedTokens, completionTokens)
      };

      if (opts.logPath) {
        mkdirSync(dirname(opts.logPath), { recursive: true });
        appendFileSync(
          opts.logPath,
          JSON.stringify({
            timestamp: new Date().toISOString(),
            label: opts.label ?? 'call',
            usage,
            finishReason,
            contentLength: content.length,
            reasoningLength: reasoning.length,
            content
          }) + '\n',
          'utf8'
        );
      }

      return {
        content,
        reasoning: reasoning.length > 0 ? reasoning : null,
        usage,
        rawId
      };
    } catch (err) {
      clearTimeout(hardTimer);
      if (stallTimer) clearTimeout(stallTimer);
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < maxAttempts) {
        const backoffMs = Math.min(45_000, 8_000 * attempt);
        console.error(
          `[savant:${opts.label ?? 'call'}] Network/timeout error (attempt ${attempt}/${maxAttempts}), retrying in ${Math.round(backoffMs / 1000)}s: ${lastError.message}`
        );
        await sleep(backoffMs);
      }
    }
  }

  throw lastError ?? new Error('callSavant failed after retries');
}

/**
 * Robust JSON extractor for LLM outputs (supports fenced ```json blocks or bare arrays/objects).
 */
export function extractJsonPayload<T>(raw: string): T | null {
  const trimmed = raw.trim();
  const candidates: string[] = [];

  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRegex.exec(trimmed)) !== null) {
    if (m[1]) candidates.push(m[1].trim());
  }

  candidates.push(trimmed);

  const firstObj = trimmed.indexOf('{');
  const lastObj = trimmed.lastIndexOf('}');
  if (firstObj !== -1 && lastObj > firstObj) {
    candidates.push(trimmed.slice(firstObj, lastObj + 1));
  }
  const firstArr = trimmed.indexOf('[');
  const lastArr = trimmed.lastIndexOf(']');
  if (firstArr !== -1 && lastArr > firstArr) {
    candidates.push(trimmed.slice(firstArr, lastArr + 1));
  }

  for (const cand of candidates) {
    try {
      return JSON.parse(cand) as T;
    } catch {
      // try next
    }
  }
  return null;
}
