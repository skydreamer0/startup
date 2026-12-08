#!/bin/sh
set -eu
cd "$(dirname "$0")"
root=$(pwd -P)
build=$(mktemp -d "${TMPDIR:-/tmp}/pharmacy-trial.XXXXXXXX")
trap 'rm -rf "$build"' EXIT HUP INT TERM
app="$build/PharmacyTrial.app"
mkdir -p "$app/Contents/MacOS"
/usr/bin/swiftc "$root/TrialLauncher.swift" -o "$app/Contents/MacOS/PharmacyTrial"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>local.pharmacy.trial</string><key>CFBundleExecutable</key><string>PharmacyTrial</string><key>CFBundleName</key><string>PharmacyTrial</string></dict></plist>
PLIST
/usr/bin/open -W -n "$app" --args "$root"
