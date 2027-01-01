#!/bin/zsh
# 构建投资平台 Mac app：swiftc 编译 + app bundle + 图标 + ad-hoc 签名
set -e
cd "$(dirname "$0")"

APP=InvestPlatform.app
rm -rf "$APP" icons.iconset
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" icons.iconset

echo "==> swiftc 编译"
swiftc -O -framework Cocoa -framework WebKit -framework UserNotifications -framework ServiceManagement main.swift monitor.swift proxy.swift -o "$APP/Contents/MacOS/InvestPlatform"

echo "==> Info.plist"
cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>InvestPlatform</string>
  <key>CFBundleDisplayName</key><string>投资平台</string>
  <key>CFBundleIdentifier</key><string>com.langang.investplatform</string>
  <key>CFBundleExecutable</key><string>InvestPlatform</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>LSApplicationCategoryType</key><string>public.app-category.finance</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key><true/>
  </dict>
</dict>
</plist>
PLIST

echo "==> 图标"
python3 make_icon.py && iconutil -c icns icons.iconset -o "$APP/Contents/Resources/AppIcon.icns" \
  && echo "图标 OK" || echo "图标生成失败（跳过，用默认图标）"

echo "==> ad-hoc 签名"
codesign --force -s - "$APP"

echo "==> 完成: $(pwd)/$APP"
