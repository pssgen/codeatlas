#!/usr/bin/env bash
# Call-resolution accuracy on real repositories. chi and flask were used while developing the resolver; the others were held out.
cd "$(dirname "$0")/.."; mkdir -p data/repos
PY=.venv/bin/python; [ -x .venv/Scripts/python.exe ] && PY=.venv/Scripts/python.exe
(cd eval/gotruth && go build -o "../../bin/gotruth$(go env GOEXE)" .) ; (cd eval/tstruth && npm install --silent)
while read -r lang slug; do
  d=data/repos/${slug#*/}; [ -d "$d" ] || git clone -q --depth 1 "https://github.com/$slug" "$d"
  $PY eval/calls.py "$lang" "$d"
done <<< "go go-chi/chi
go spf13/cobra
go gin-gonic/gin
python pallets/flask
python pallets/click
python psf/requests
ts honojs/hono
ts pmndrs/zustand
ts colinhacks/zod"
