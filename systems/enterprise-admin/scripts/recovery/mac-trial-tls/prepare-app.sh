#!/bin/sh
# Build this local companion beside a fixed native kit, or in its recovery folder.
set -eu
umask 077
cd "$(dirname "$0")"
dest=$1
case "$dest" in /*) ;; *) exit 2 ;; esac
test -d "$dest"
target="$dest/PharmacyTrialCertificates.app"
test ! -e "$target"
build=$(mktemp -d "$dest/.pharmacy-cert-app.XXXXXXXX")
trap '/bin/rm -rf "$build"' EXIT HUP INT TERM
app="$build/PharmacyTrialCertificates.app"
/bin/mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
/usr/bin/swiftc CertificateAssistant.swift -o "$app/Contents/MacOS/CertificateAssistant"
/bin/chmod 755 "$app/Contents/MacOS/CertificateAssistant"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.pharmacy.trial.certificates</string>
<key>CFBundleExecutable</key><string>CertificateAssistant</string>
<key>CFBundleName</key><string>PharmacyTrialCertificates</string>
<key>CFBundleDisplayName</key><string>藥局試用憑證</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
PLIST
/bin/cp certificates.py 裝置信任與續期.txt "$app/Contents/Resources/"
/usr/bin/codesign --force --sign - "$app"
/usr/bin/codesign --verify --strict "$app"
/bin/mv "$app" "$target"
