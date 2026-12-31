#!/usr/bin/env bash
# 微课工坊 · 电脑端测试台一键启动
cd "$(dirname "$0")" || exit 1
PORT=${LAB_PORT:-8792}
echo "正在启动微课工坊电脑端测试台…"
LAB_PORT="$PORT" node server.js &
PID=$!
sleep 1
(xdg-open "http://127.0.0.1:$PORT" >/dev/null 2>&1 &) || true
echo "浏览器地址：http://127.0.0.1:$PORT"
echo "关闭此窗口或按 Ctrl+C 即可停止测试台"
wait $PID
