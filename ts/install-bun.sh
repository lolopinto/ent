#!/bin/sh
# Hashes from the official bun-v1.4.4 release assets. Update both together.
set -eu
version="${1:?expected Bun version}"
case "${2:?expected target architecture}" in
  amd64)
    # Bun 1.4.4 ships the same executable in its x64 and x64-baseline
    # archives. It selects AVX2 at runtime. Recheck this when upgrading.
    arch=x64
    sha=bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c
    ;;
  arm64)
    arch=aarch64
    sha=baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e
    ;;
  *) echo "unsupported Bun architecture: $2" >&2; exit 1 ;;
esac

archive="$(mktemp)"
trap 'rm -f "$archive"' EXIT
curl -fsSL --retry 3 "https://github.com/oven-sh/bun/releases/download/bun-v$version/bun-linux-$arch.zip" -o "$archive"
printf '%s  %s\n' "$sha" "$archive" | sha256sum -c -
mkdir -p "$BUN_INSTALL/bin"
unzip -p "$archive" "bun-linux-$arch/bun" > "$BUN_INSTALL/bin/bun"
chmod 755 "$BUN_INSTALL/bin/bun"
ln -s bun "$BUN_INSTALL/bin/bunx"
test "$("$BUN_INSTALL/bin/bun" --version)" = "$version"
