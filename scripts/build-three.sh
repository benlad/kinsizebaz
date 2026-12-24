#!/bin/sh
# Rebuild web/vendor/three.min.js, the parts of Three.js (MIT licence) that the City view uses,
# from scripts/three-entry.js. Needs node and npm. Run it after changing THREE_VERSION or the
# names in scripts/three-entry.js; the result is committed, so building KinSizeBaz needs neither.
set -eu
THREE_VERSION=0.188.0
ESBUILD_VERSION=0.28.2

cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp scripts/three-entry.js "$work/entry.js"
(cd "$work" && npm init -y >/dev/null && npm install --silent --no-audit --no-fund "three@$THREE_VERSION" "esbuild@$ESBUILD_VERSION")
"$work/node_modules/.bin/esbuild" "$work/entry.js" --bundle --minify --format=esm --target=es2020 \
  --legal-comments=inline --log-level=warning \
  --banner:js="/* Three.js $THREE_VERSION (https://threejs.org, MIT licence), built by scripts/build-three.sh */" \
  --outfile=web/vendor/three.min.js
ls -l web/vendor/three.min.js
