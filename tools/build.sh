#!/usr/bin/env bash
# 微课工坊 · 一键编译 Windows / Linux(x64,arm64) / Android 三端安装包
# 用法：bash tools/build.sh            # 编译全部
#       bash tools/build.sh desktop    # 只编译 Windows + Linux
#       bash tools/build.sh android    # 只编译 Android
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VER="$(node -p "require('$ROOT/app/version.json').version")"
OUT="${OUT:-$ROOT/dist-apps}"
ONLY="${1:-all}"
mkdir -p "$OUT"

echo "==> 版本一致性校验（v$VER）"
node "$ROOT/tools/release.js" --check

if [ "$ONLY" = "all" ] || [ "$ONLY" = "desktop" ]; then
  echo "==> 编译 Windows 便携版（Electron / electron-builder）"
  cd "$ROOT/desktop"
  env -u NODE_OPTIONS ./node_modules/.bin/electron-builder --win --x64
  WIN_EXE="$(find dist -maxdepth 1 -name "微课工坊 ${VER}.exe" -type f | head -1)"
  if [ -z "$WIN_EXE" ]; then echo "未找到 Windows 产物"; exit 1; fi
  cp -f "$WIN_EXE" "$OUT/微课工坊-Windows版-${VER}.exe"
  echo "    -> $OUT/微课工坊-Windows版-${VER}.exe"

  echo "==> 编译 Linux x64 / ARM64 便携目录与安装包"
  for ARCH in x64 arm64; do
    rm -rf dist/linux-unpacked dist/linux-${ARCH}-unpacked
    env -u NODE_OPTIONS ./node_modules/.bin/electron-builder --linux dir --${ARCH}
    if [ "$ARCH" = arm64 ]; then rm -rf dist/linux-arm64-unpacked/clang_x64_v8_arm64; fi
    bash "$ROOT/tools/package-linux.sh" "dist/linux-${ARCH}-unpacked" "$ARCH" "$VER" "$OUT"
  done
fi

if [ "$ONLY" = "all" ] || [ "$ONLY" = "android" ]; then
  echo "==> 编译安卓 APK（Capacitor / Gradle）"
  export JAVA_HOME="${JAVA_HOME:-$ROOT/build-tools/jdk17-arm}"
  export ANDROID_HOME="${ANDROID_HOME:-$ROOT/build-tools/android-sdk}"
  export ANDROID_SDK_ROOT="$ANDROID_HOME"
  export PATH="$JAVA_HOME/bin:$PATH"
  export GRADLE_USER_HOME="${GRADLE_USER_HOME:-$HOME/.gradle}"
  if [ ! -f "$ROOT/android/android/app/libs/ffmpeg-kit-min-gpl-6.0-2.LTS.aar" ]; then
    echo "缺少 ffmpeg-kit AAR，请先按 android/android/app/libs/README.md 下载"; exit 1
  fi
  cd "$ROOT/android/android"
  GRADLE="${GRADLE:-$ROOT/build-tools/gradle-dist/gradle-8.2.1/bin/gradle}"
  "$GRADLE" assembleDebug --offline --no-daemon
  cp -f app/build/outputs/apk/debug/app-debug.apk "$OUT/微课工坊-安卓版-${VER}.apk"
  echo "    -> $OUT/微课工坊-安卓版-${VER}.apk"
  "$ANDROID_HOME/build-tools/34.0.0/apksigner" verify "$OUT/微课工坊-安卓版-${VER}.apk"
fi

echo "全部完成，产物在：$OUT"
