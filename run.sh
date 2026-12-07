#!/usr/bin/env bash
# 启动米游社 Cos 画廊（默认 0.0.0.0:8973）
set -euo pipefail
cd "$(dirname "$0")"
exec python3 -m cosgallery "$@"
