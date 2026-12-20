#!/bin/sh
# Exercise SWC's minimatch override on both included and excluded paths.
set -eu
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
cd "$fixture"
mkdir src
echo 'const value: number = 42; console.log(value);' > src/keep.ts
cp src/keep.ts src/skip.ts
swc src --ignore '**/skip.ts' --out-dir out -C jsc.parser.syntax=typescript
test "$(node out/src/keep.js)" = 42
test ! -e out/src/skip.js
