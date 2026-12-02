#!/bin/sh
set -eu

mkdir -p dist
cp server/server.js dist/server.js
cp -R server/lib dist/lib
cp -R public dist/public
rm -f dist/public/data.json
cp run.sh package.json dist/
chmod 755 dist/run.sh
