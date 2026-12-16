import * as e262 from '@engine262/engine262';

const MARKER = '__SCHISM_OUT__:';

async function main() {
  const code = await new Response(Bun.stdin).text();
  try {
    const agent = new e262.Agent({});
    e262.setSurroundingAgent(agent);
    const realm = new e262.ManagedRealm({});
    const completion = realm.evaluateScriptSkipDebugger(code) as {
      Type?: string;
      Value?: { stringValue?: () => string };
    };

    if (completion?.Type === 'normal' && typeof completion.Value?.stringValue === 'function') {
      console.log(MARKER + completion.Value.stringValue());
      process.exit(0);
    }

    if (completion?.Type === 'throw' && completion.Value) {
      const inspected = e262.inspect(completion.Value as Parameters<typeof e262.inspect>[0]);
      const isSyntax = /SyntaxError/.test(inspected);
      console.log(
        MARKER +
          JSON.stringify({
            status: isSyntax ? 'syntax_error' : 'throw',
            errorName: isSyntax ? 'SyntaxError' : 'Error',
            errorMessage: inspected.slice(0, 200)
          })
      );
      process.exit(0);
    }

    console.log(
      MARKER +
        JSON.stringify({
          status: 'throw',
          errorName: 'AbruptCompletion',
          errorMessage: String(completion?.Type ?? 'unknown')
        })
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(
      MARKER +
        JSON.stringify({
          status: /SyntaxError/.test(msg) ? 'syntax_error' : 'throw',
          errorName: err instanceof Error ? err.name : 'Error',
          errorMessage: msg.slice(0, 200)
        })
    );
  }
}

await main();
