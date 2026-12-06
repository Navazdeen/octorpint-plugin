#!/usr/bin/env bash
# Builds kobra_ui/static/vendor/plotlibs.js: one IIFE that sets globalThis.KobraPlotLibs =
# {gerberParser, gerberPlotter, whatsThatGerber, ClipperLib, JSZip}. Versions are pinned exactly.
# events and buffer are the browser stand-ins for the Node built-ins that readable-stream
# (used by gerber-parser / gerber-plotter) requires.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="$here/../../kobra_ui/static/vendor/plotlibs.js"
cd "$here"

npm install --no-audit --no-fund --save-exact \
  gerber-parser@4.2.7 gerber-plotter@4.2.8 whats-that-gerber@4.2.7 clipper-lib@6.4.2 jszip@3.10.1 \
  events@3.3.0 buffer@6.0.3

mkdir -p "$(dirname "$out")"
meta="$(mktemp)"
trap 'rm -f "$meta"' EXIT
npx --yes esbuild@0.20.2 entry.js --bundle --format=iife --minify --platform=browser \
  --legal-comments=eof --metafile="$meta" --outfile="$out"
node licenses.js "$meta" "$(dirname "$out")/LICENSES.md"
echo "built $out ($(wc -c <"$out") bytes)"
