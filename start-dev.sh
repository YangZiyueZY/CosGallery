#!/usr/bin/env bash
# 一键启动 Cos 画廊本地局域网开发服务器（后端 8973 + 前端 5174，5173 常被本机其它服务占用）
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT/backend"
exec python3 -m cosgallery --host 0.0.0.0 --port 8973 &
BACK_PID=$!
trap 'kill $BACK_PID 2>/dev/null || true' EXIT
cd "$ROOT/frontend"
API_TARGET=http://127.0.0.1:8973 exec pnpm exec vite --host 0.0.0.0 --port 5174
