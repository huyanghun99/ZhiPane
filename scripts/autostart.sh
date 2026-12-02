#!/usr/bin/env bash
# ZhiPane dev stack — idempotent auto-start.
#
# Safe to run on every shell start, from supervisord at workspace boot, or by
# hand. It never starts a duplicate: healthy services short-circuit in the fast
# path, and concurrent invocations are serialised with flock.
#
#   bash /workspace/scripts/autostart.sh          # start / repair the stack
#   tail -f /tmp/zhipane-autostart.log            # what it did
#
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG=/tmp/zhipane-autostart.log
LOCK=/tmp/zhipane-autostart.lock
API_URL=http://127.0.0.1:39280/health
WEB_URL=http://127.0.0.1:5173/

log() { printf '[%s] %s\n' "$(date -u +%FT%TZ)" "$*" >> "$LOG"; }

api_up() { curl -fsS -m 2 "$API_URL" >/dev/null 2>&1; }
web_up() { curl -fsS -m 2 -o /dev/null "$WEB_URL" >/dev/null 2>&1; }

# --- self-heal the supervisord unit -----------------------------------------
# /usr/local/share/supervisor lives in the container layer and may be rebuilt
# when the workspace restarts; /workspace is persistent. Restore on every run.
SRC_CONF="$ROOT/scripts/zhipane-supervisor.conf"
DEST_CONF=/usr/local/share/supervisor/zhipane.conf
if [ -f "$SRC_CONF" ] && [ ! -f "$DEST_CONF" ] && [ -w /usr/local/share/supervisor ]; then
  cp "$SRC_CONF" "$DEST_CONF" && log "restored supervisord unit"
fi

# --- fast path ---------------------------------------------------------------
# Most shell starts hit this: no docker/ps/pnpm work at all.
if api_up && web_up; then exit 0; fi

# --- serialise ---------------------------------------------------------------
exec 9>"$LOCK"
if ! flock -n 9; then log "another autostart is already running"; exit 0; fi

log "autostart begin (api=$(api_up && echo up || echo down), web=$(web_up && echo up || echo down))"

# --- database ----------------------------------------------------------------
if ! docker ps --format '{{.Names}}' 2>/dev/null | grep -qx zhipane-db; then
  log "starting zhipane-db"
  (cd "$ROOT" && docker compose up -d db) >> "$LOG" 2>&1
fi
DB_READY=0
for _ in $(seq 1 90); do
  if docker exec zhipane-db pg_isready -U zhipane -d zhipane >/dev/null 2>&1; then
    DB_READY=1
    break
  fi
  sleep 1
done
if [ "$DB_READY" -ne 1 ]; then
  log "ERROR: database did not become ready within 90s"
  exit 1
fi

# --- migrations --------------------------------------------------------------
if ! (cd "$ROOT/apps/server" && pnpm db:migrate) >> "$LOG" 2>&1; then
  log "WARN: db:migrate failed (continuing; schema is usually already current)"
fi

# --- backend -----------------------------------------------------------------
if ! api_up; then
  log "starting backend (39280)"
  nohup setsid bash -c "cd '$ROOT/apps/server' && exec pnpm start" \
    > /tmp/zhipane-server.log 2>&1 < /dev/null &
fi

# --- frontend ----------------------------------------------------------------
if ! web_up; then
  log "starting frontend (5173)"
  nohup setsid bash -c "cd '$ROOT/apps/web' && exec pnpm dev" \
    > /tmp/zhipane-web.log 2>&1 < /dev/null &
fi

# --- wait for both -----------------------------------------------------------
for _ in $(seq 1 60); do
  if api_up && web_up; then break; fi
  sleep 1
done
log "autostart end (api=$(api_up && echo up || echo down), web=$(web_up && echo up || echo down))"

api_up && web_up
