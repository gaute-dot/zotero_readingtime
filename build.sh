#!/usr/bin/env bash
# Packages the plugin into build/zotero-readingtime-<version>.xpi
set -euo pipefail
cd "$(dirname "$0")"
version=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' src/manifest.json | head -1)
mkdir -p build
out="build/zotero-readingtime-${version}.xpi"
rm -f "$out"
(cd src && zip -qr "../$out" .)
echo "Built $out"
