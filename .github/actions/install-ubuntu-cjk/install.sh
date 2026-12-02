#!/usr/bin/env bash
set -euo pipefail

cache_dir="${RUNNER_TEMP:?}/ubuntu-cjk"
mkdir -p "$cache_dir"
cd "$cache_dir"
package="${PACKAGE_FILENAME:?}"
digest="${PACKAGE_SHA256:?}"
verify() {
  [[ -f "$1" && ! -L "$1" ]] && printf '%s  %s\n' "$digest" "$1" | sha256sum -c - >/dev/null
}

if ! verify "$package"; then
  # The cached archive can be incomplete. Only install a freshly verified file.
  tmp=$(mktemp ./download.XXXXXX)
  trap 'rm -f -- "$tmp"' EXIT
  for mirror in https://azure.archive.ubuntu.com/ubuntu https://archive.ubuntu.com/ubuntu; do
    echo "Fetching $package from $mirror"
    if curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
        --connect-timeout 8 --max-time 50 --speed-limit 65536 --speed-time 12 \
        --output "$tmp" "$mirror/pool/main/f/fonts-noto-cjk/$package" && verify "$tmp"; then
      mv -f -- "$tmp" "$package"
      break
    fi
    echo "Download or SHA256 check failed at $mirror" >&2
  done
fi
if ! verify "$package"; then
  echo "Missing or invalid Ubuntu CJK package ($digest); cannot install." >&2
  exit 1
fi
echo "Verified $package SHA256 $digest"
sudo dpkg --install "./$package"
dpkg-query -W -f='${Package} ${Version} ${Status}\n' fonts-noto-cjk
fc-match 'sans-serif:lang=zh-tw'
fc-list :lang=zh-tw family | grep -F 'Noto Sans CJK'
