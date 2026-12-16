import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunArtifact } from '../types.ts';
import { PROJECT_ROOT, QJS_BINARY } from '../core/corpus.ts';
import { MUTANT_QJS_BINARY } from '../core/mutations.ts';
import { computeVerdict, executeProbeAcrossEngines } from '../core/oracle.ts';
import { LATEST_ARTIFACT_PATH } from '../core/runner.ts';

const WEB_DIR = join(PROJECT_ROOT, 'src', 'web');

async function buildClientBundle(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [join(WEB_DIR, 'app.tsx')],
    target: 'browser',
    format: 'esm',
    minify: false
  });
  if (!result.success) {
    const msgs = result.logs.map((l) => l.message).join('\n');
    throw new Error(`Client bundle failed:\n${msgs}`);
  }
  return await result.outputs[0]!.text();
}

export function startWebServer(port = 4173) {
  let cachedJs: string | null = null;

  const server = Bun.serve({
    port,
    async fetch(req) {
      const url = new URL(req.url);

      if (url.pathname === '/' || url.pathname === '/index.html') {
        const html = readFileSync(join(WEB_DIR, 'index.html'), 'utf8');
        return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }

      if (url.pathname === '/styles.css') {
        const css = readFileSync(join(WEB_DIR, 'styles.css'), 'utf8');
        return new Response(css, { headers: { 'Content-Type': 'text/css; charset=utf-8' } });
      }

      if (url.pathname === '/app.js') {
        if (!cachedJs || process.env.SCHISM_DEV === '1') {
          cachedJs = await buildClientBundle();
        }
        return new Response(cachedJs, {
          headers: { 'Content-Type': 'application/javascript; charset=utf-8' }
        });
      }

      if (url.pathname === '/api/artifact') {
        if (!existsSync(LATEST_ARTIFACT_PATH)) {
          return Response.json(
            { error: 'No run artifact found yet. Run `bun run schism audit` first.' },
            { status: 404 }
          );
        }
        const raw = readFileSync(LATEST_ARTIFACT_PATH, 'utf8');
        return new Response(raw, { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
      }

      if (url.pathname === '/api/reexecute' && req.method === 'POST') {
        try {
          const body = (await req.json()) as { probeJs?: string; target?: 'clean' | 'mutant' };
          const probeJs = body.probeJs?.trim();
          if (!probeJs || probeJs.length > 5000) {
            return Response.json({ error: 'Invalid probeJs payload' }, { status: 400 });
          }
          const qjsBinary = body.target === 'mutant' ? MUTANT_QJS_BINARY : QJS_BINARY;
          const outcomes = await executeProbeAcrossEngines(probeJs, { qjsBinary });
          const { verdict, reason } = computeVerdict(outcomes);
          return Response.json({
            target: body.target ?? 'clean',
            verdict,
            verdictReason: reason,
            outcomes,
            executedAt: new Date().toISOString()
          });
        } catch (err) {
          return Response.json(
            { error: err instanceof Error ? err.message : String(err) },
            { status: 500 }
          );
        }
      }

      if (url.pathname === '/api/verify-all' && req.method === 'POST') {
        if (!existsSync(LATEST_ARTIFACT_PATH)) {
          return Response.json({ error: 'No artifact found' }, { status: 404 });
        }
        const artifact = JSON.parse(readFileSync(LATEST_ARTIFACT_PATH, 'utf8')) as RunArtifact;
        const confirmed = artifact.wildFindings.filter(
          (f) => f.verdict === 'CONFIRMED_UNANIMOUS' || f.verdict === 'CONFIRMED_SPEC_MAJORITY'
        );
        const results = await Promise.all(
          confirmed.map(async (f) => {
            const outcomes = await executeProbeAcrossEngines(f.probeJs, { qjsBinary: QJS_BINARY });
            const computed = computeVerdict(outcomes);
            return {
              id: f.id,
              verdict: computed.verdict,
              verdictReason: computed.reason,
              outcomes
            };
          })
        );
        return Response.json({
          total: results.length,
          reproduced: results.filter(
            (r) => r.verdict === 'CONFIRMED_UNANIMOUS' || r.verdict === 'CONFIRMED_SPEC_MAJORITY'
          ).length,
          results,
          verifiedAt: new Date().toISOString()
        });
      }

      return new Response('Not found', { status: 404 });
    }
  });

  console.log(`SCHISM forensic dashboard listening on http://localhost:${server.port}`);
  return server;
}
