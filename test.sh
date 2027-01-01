#!/usr/bin/env bash
# Go unit tests, then Python tests (the latter need Neo4j: docker compose up -d).
set -e
cd "$(dirname "$0")"
PY=.venv/bin/python; [ -x .venv/Scripts/python.exe ] && PY=.venv/Scripts/python.exe
export CGO_ENABLED=1
if ! command -v gcc >/dev/null && ! command -v clang >/dev/null; then
  case "$(go env GOOS)" in windows) export CC="$(cygpath -m "$PWD/$PY") -m ziglang cc -target x86_64-windows-gnu" ;; *) export CC="$PWD/$PY -m ziglang cc" ;; esac
fi
(cd indexer && go vet . && go test .)
"$PY" -m pytest -q tests
