#!/usr/bin/env bash
# 启动 Cos 画廊后端（默认 0.0.0.0:8973；公开只读 API）
set -euo pipefail
cd "$(dirname "$0")"
exec python3 -m cosgallery "$@"
