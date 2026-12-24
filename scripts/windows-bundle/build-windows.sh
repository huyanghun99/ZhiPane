#!/usr/bin/env bash
# Build the Windows one-click installer on a Linux host.
# Requires: node 22, pnpm, go 1.21+, makensis (apt install nsis), curl, unzip, zip.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d /tmp/zhipane-bundle.XXXXXX)"
echo "[build] workdir=$WORK"

PG_VER="16.4-1"
NODE_VER="22.13.1"
ARGON2_VER="0.41.1"
PHC_VER="1.0.0"
NGGYB_VER="4.8.4"

mkdir -p "$WORK/downloads" "$WORK/app/runtime"
cd "$WORK/downloads"

echo "[build] downloading Windows binaries..."
curl -fsSL -o pg16.zip "https://get.enterprisedb.com/postgresql/postgresql-${PG_VER}-windows-x64-binaries.zip"
curl -fsSL -o node-win.zip "https://nodejs.org/dist/v${NODE_VER}/node-v${NODE_VER}-win-x64.zip"
curl -fsSL -o vector-pg16.zip "https://github.com/andreiramani/pgvector_pgsql_windows/releases/download/1.0.0/vector.v1.0.0-pg16.zip"
npm pack "argon2@${ARGON2_VER}" --silent >/dev/null
npm pack "@phc/format@${PHC_VER}" --silent >/dev/null
npm pack "node-gyp-build@${NGGYB_VER}" --silent >/dev/null

echo "[build] extracting + trimming PostgreSQL..."
unzip -q -o pg16.zip 'pgsql/bin/*' 'pgsql/lib/*' 'pgsql/share/*' -d "$WORK/app/runtime"
PG="$WORK/app/runtime/pgsql"
cd "$PG/bin"
KEEP="initdb.exe pg_ctl.exe postgres.exe pg_isready.exe psql.exe pg_dump.exe pg_dumpall.exe pg_restore.exe pg_controldata.exe pg_resetwal.exe createdb.exe createuser.exe dropdb.exe dropuser.exe zic.exe"
for f in *.exe; do case " $KEEP " in *" $f "*) ;; *) rm -f "$f";; esac; done
rm -f wx*.dll testplug.dll
cd "$PG/lib"; rm -f *.lib
cd "$PG/share"; rm -rf locale
# Keep the entire extension/ directory: initdb's bootstrap CREATE EXTENSION
# plpgsql requires plpgsql.control + plpgsql--1.0.sql (only ~1.8 MB total).

echo "[build] installing pgvector..."
unzip -q -o vector-pg16.zip -d "$WORK/vector"
cp -f "$WORK/vector/lib/vector.dll" "$PG/lib/"
cp -f "$WORK/vector/share/extension/"* "$PG/share/extension/"

echo "[build] extracting Node..."
unzip -q -o node-win.zip -d "$WORK/node"
mkdir -p "$WORK/app/runtime/node"
mv "$WORK/node/node-v${NODE_VER}-win-x64"/* "$WORK/app/runtime/node/"
find "$WORK/app/runtime/node" -mindepth 1 -maxdepth 1 ! -name 'node.exe' ! -name 'LICENSE' -exec rm -rf {} +

echo "[build] building web..."
(cd "$ROOT" && pnpm --filter @zhipane/web build)
mkdir -p "$WORK/app/runtime/apps/web"
cp -r "$ROOT/apps/web/dist" "$WORK/app/runtime/apps/web/"

echo "[build] bundling server..."
SRV="$WORK/app/runtime/apps/server"
mkdir -p "$SRV/dist" "$SRV/src/db" "$SRV/node_modules/argon2" "$SRV/node_modules/@phc/format" "$SRV/node_modules/node-gyp-build"
ESBUILD="$ROOT/node_modules/.pnpm/node_modules/.bin/esbuild"
BANNER='import { createRequire as __cr } from "node:module"; var require = __cr(import.meta.url);'
"$ESBUILD" "$ROOT/apps/server/dist/index.js" --bundle --platform=node --format=esm --target=node22 \
  --external:argon2 --banner:js="$BANNER" --outfile="$SRV/dist/server.mjs"
"$ESBUILD" "$ROOT/scripts/windows-bundle/launcher/migrate-entry.ts" --bundle --platform=node --format=esm --target=node22 \
  --external:argon2 --banner:js="$BANNER" --outfile="$SRV/dist/migrate.mjs"
sed -i "s/serve({ fetch: app.fetch, port: env.PORT }/serve({ fetch: app.fetch, port: env.PORT, hostname: '127.0.0.1' }/" "$SRV/dist/server.mjs"
cp -r "$ROOT/apps/server/src/db/migrations" "$SRV/src/db/"

tar -xzf "$WORK/downloads/argon2-${ARGON2_VER}.tgz" -C "$SRV/node_modules/argon2" --strip-components=1
tar -xzf "$WORK/downloads/phc-format-${PHC_VER}.tgz" -C "$SRV/node_modules/@phc/format" --strip-components=1
tar -xzf "$WORK/downloads/node-gyp-build-${NGGYB_VER}.tgz" -C "$SRV/node_modules/node-gyp-build" --strip-components=1
find "$SRV/node_modules/argon2/prebuilds" -mindepth 1 -maxdepth 1 ! -name 'win32-x64' -exec rm -rf {} +

echo "[build] generating product icon..."
python3 "$ROOT/scripts/windows-bundle/gen-icon.py" "$WORK/app/ZhiPane.ico"

echo "[build] compiling launcher..."
(cd "$ROOT/scripts/windows-bundle/launcher" && CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -ldflags="-s -w -H windowsgui" -o "$WORK/app/ZhiPane.exe" .)

echo "[build] creating installer..."
cp "$ROOT/scripts/windows-bundle/installer.nsi" "$WORK/"
cp "$ROOT/scripts/windows-bundle/stop-app.ps1" "$WORK/"
cp "$WORK/app/ZhiPane.ico" "$WORK/ZhiPane.ico"
(cd "$WORK" && makensis -V2 installer.nsi)
mkdir -p "$ROOT/dist"
cp -f "$WORK/ZhiPane-Setup-0.1.0.exe" "$ROOT/dist/"
echo "[build] done -> $ROOT/dist/ZhiPane-Setup-0.1.0.exe"
