#!/bin/sh
set -eu
cd "$(dirname "$0")"
root=$(pwd -P)
case "$#:${1:-}" in 0:|1:--prepare-finder-app) ;; *) echo 'Usage: Launch-Pharmacy.command [--prepare-finder-app]' >&2; exit 2 ;; esac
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
# The application lives inside a private owner-only kit. The signed executable
# itself needs standard +x bits for Apple distribution diagnostics.
chmod 755 "$app/Contents/MacOS/PharmacyTrial"
# Seal the complete local bundle rather than only the Mach-O executable.
# This ad-hoc signature is not Developer ID, notarization or store approval.
/usr/bin/codesign --force --sign - "$app"
/usr/bin/codesign --verify --strict "$app"
if [ "${1:-}" = "--prepare-finder-app" ]; then
  # Create a new adjacent bundle, never modify an existing installation.
  # Write Info.plist last so a partial copy isn't advertised as launchable.
  target="$root/PharmacyHost.app"
  test ! -e "$target" && test ! -e "$root/PharmacyCandidate.app" && test ! -e "$root/PharmacyTrialCertificates.app" || exit 1
  test ! -e "$root/VisionOCR" || exit 1
  /usr/bin/swiftc -O "$root/../../../../scripts/ocr-evaluation/vision/VisionOCR.swift" -o "$build/VisionOCR"
  /bin/sh "$root/mac-trial-tls/prepare-app.sh" "$build"
  /bin/mkdir -m 700 "$target"
  /bin/mkdir -p "$target/Contents/MacOS"
  /bin/cp "$app/Contents/MacOS/PharmacyTrial" "$target/Contents/MacOS/"
  /bin/chmod 755 "$target/Contents/MacOS/PharmacyTrial"
  /bin/cp -R "$app/Contents/_CodeSignature" "$target/Contents/"
  /bin/cp "$app/Contents/Info.plist" "$target/Contents/Info.plist"
  /usr/bin/codesign --verify --strict "$target"
  candidate="$build/PharmacyCandidate.app"
  /bin/cp -R "$app" "$candidate"
  /usr/libexec/PlistBuddy -c 'Set :CFBundleIdentifier local.pharmacy.trial.candidate' "$candidate/Contents/Info.plist"
  /usr/libexec/PlistBuddy -c 'Set :CFBundleName PharmacyCandidate' "$candidate/Contents/Info.plist"
  /usr/bin/codesign --force --sign - "$candidate"
  /usr/bin/codesign --verify --strict "$candidate"
  /bin/mv "$candidate" "$root/PharmacyCandidate.app"
  /bin/mv "$build/VisionOCR" "$root/VisionOCR"
  /bin/mv "$build/PharmacyTrialCertificates.app" "$root/PharmacyTrialCertificates.app"
  printf '%s\n' "$target"
else
  /usr/bin/open -W -n "$app" --args "$root"
fi
