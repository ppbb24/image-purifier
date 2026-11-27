#!/bin/bash
cd "$(dirname "$0")"

# Auto-compile native engine if missing
if [ ! -x "./bin/media_engine" ]; then
  echo "正在首次编译 macOS 原生媒体处理引擎..."
  mkdir -p ./bin /tmp/swift-module-cache
  TMPDIR=/tmp swiftc -O -module-cache-path /tmp/swift-module-cache ./engine/main.swift -o ./bin/media_engine
fi

PORT=8789
echo "正在启动「图片净化」本地服务 (http://127.0.0.1:${PORT})..."
(sleep 1 && open "http://127.0.0.1:${PORT}") &
exec /usr/bin/python3 ./server.py
