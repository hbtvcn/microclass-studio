#!/usr/bin/env bash
# 微课工坊 · Linux 便携 tar.gz 与 deb 打包脚本
# 用法：bash tools/package-linux.sh <unpacked目录> <x64|arm64> <版本号> <输出目录>
set -euo pipefail
UNPACKED="${1:?需要 linux-unpacked 目录}"
ARCH="${2:?x64 或 arm64}"
VER="${3:?版本号}"
OUT="${4:?输出目录}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NAME="微课工坊-Linux-${ARCH}-${VER}"
DEB_ARCH="amd64"; [ "$ARCH" = "arm64" ] && DEB_ARCH="arm64"
mkdir -p "$OUT"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# 1) 便携 tar.gz
cp -a "$UNPACKED" "$TMP/$NAME"
cat > "$TMP/$NAME/启动微课工坊.sh" <<'EOF'
#!/usr/bin/env bash
cd "$(dirname "$0")"
exec ./microclass-studio "$@"
EOF
chmod +x "$TMP/$NAME/启动微课工坊.sh" "$TMP/$NAME/microclass-studio"
cp -f "$ROOT/docs/功能与使用说明.md" "$TMP/$NAME/功能与使用说明.md"
tar -czf "$OUT/$NAME.tar.gz" -C "$TMP" "$NAME"
echo "  ✔ $OUT/$NAME.tar.gz ($(stat -c%s "$OUT/$NAME.tar.gz") bytes)"

# 2) deb 包
DEB="$TMP/deb"
mkdir -p "$DEB/DEBIAN" "$DEB/opt/microclass-studio" "$DEB/usr/bin" \
         "$DEB/usr/share/applications" "$DEB/usr/share/icons/hicolor/512x512/apps"
cp -a "$UNPACKED/." "$DEB/opt/microclass-studio/"
ln -s /opt/microclass-studio/microclass-studio "$DEB/usr/bin/microclass-studio"
cp -f "$ROOT/app/icons/icon-512.png" "$DEB/usr/share/icons/hicolor/512x512/apps/microclass-studio.png"
cat > "$DEB/usr/share/applications/microclass-studio.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=微课工坊
Name[en]=MicroClass Studio
Comment=老师微课堂自动剪辑与课件头像同步合成
Exec=/opt/microclass-studio/microclass-studio %U
Icon=microclass-studio
Terminal=false
Categories=Education;AudioVideo;Video;
StartupWMClass=microclass-studio
EOF
cat > "$DEB/DEBIAN/control" <<EOF
Package: microclass-studio
Version: ${VER}
Section: education
Priority: optional
Architecture: ${DEB_ARCH}
Maintainer: MicroClass Studio <support@example.com>
Installed-Size: $(du -sk "$DEB/opt/microclass-studio" | cut -f1)
Depends: libgtk-3-0, libnss3, libasound2, libgbm1, libxss1, libatk-bridge2.0-0, libx11-xcb1, libxcomposite1, libxdamage1, libxrandr2, libpango-1.0-0, libcups2, libdrm2
Description: 微课工坊 - 老师微课堂自动合成软件
 上传课件与绿幕老师视频，自动去停顿、绿幕抠图、按讲解翻页、
 画中画同步、响度归一化、投屏与导出 MP4。
EOF
dpkg-deb --build -Zxz "$DEB" "$OUT/$NAME.deb" >/dev/null
echo "  ✔ $OUT/$NAME.deb ($(stat -c%s "$OUT/$NAME.deb") bytes)"
