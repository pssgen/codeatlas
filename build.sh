#!/usr/bin/env bash
# Builds the Go indexer and the web interface. Tree-sitter needs a C compiler; without one, zig from the Python venv is used.
set -e
cd "$(dirname "$0")"
export CGO_ENABLED=1
if ! command -v gcc >/dev/null && ! command -v clang >/dev/null; then
  case "$(go env GOOS)" in
    windows) export CC="$(cygpath -m "$PWD/.venv/Scripts/python.exe") -m ziglang cc -target x86_64-windows-gnu" ;;
    *) export CC="$PWD/.venv/bin/python -m ziglang cc" ;;
  esac
fi
cd indexer && go build -o "../bin/atlas-index$(go env GOEXE)" . && echo "built bin/atlas-index$(go env GOEXE)"
if command -v npm >/dev/null; then cd ../web && npm ci --silent && npm run build --silent >/dev/null && echo "built the web interface"; else echo "npm not found: using the included web interface"; fi
