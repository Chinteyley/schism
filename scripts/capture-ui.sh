#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
mkdir -p assets

PORT="${1:-4177}"
bun run src/cli.ts web --port "$PORT" >/dev/null 2>&1 &
SERVER_PID=$!
trap 'kill "$SERVER_PID" 2>/dev/null || true' EXIT

sleep 2

SESSION="schism-cap-$$"
agent-browser --session "$SESSION" set viewport 1440 900
agent-browser --session "$SESSION" open "http://localhost:$PORT"
agent-browser --session "$SESSION" wait 1200
agent-browser --session "$SESSION" screenshot assets/dashboard-wild.png

# Click Benchmark tab
agent-browser --session "$SESSION" eval "Array.from(document.querySelectorAll('.tab-btn')).find(b => b.textContent?.includes('Benchmark'))?.click()"
agent-browser --session "$SESSION" wait 600
agent-browser --session "$SESSION" screenshot assets/dashboard-benchmark.png

# Click Live 4-Engine Oracle Playground tab and execute probe live
agent-browser --session "$SESSION" eval "Array.from(document.querySelectorAll('.tab-btn')).find(b => b.textContent?.includes('Oracle'))?.click()"
agent-browser --session "$SESSION" wait 400
agent-browser --session "$SESSION" eval "Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Run Probe'))?.click()"
agent-browser --session "$SESSION" wait 1200
agent-browser --session "$SESSION" screenshot assets/dashboard-playground.png

agent-browser --session "$SESSION" close
echo "Captured assets/dashboard-{wild,benchmark,playground}.png"
