#!/usr/bin/env bash
# Restore a full backup into an ISOLATED, EMPTY database. Never overwrites a
# running/original database: TARGET_DATABASE_URL must be explicitly provided.
set -euo pipefail

: "${BACKUP_PATH:?BACKUP_PATH is required (a backup directory containing database.dump)}"
: "${TARGET_DATABASE_URL:?TARGET_DATABASE_URL is required (isolated empty database)}"
: "${CONFIRM_RESTORE:=}"

if [ "$CONFIRM_RESTORE" != "yes" ]; then
  echo "Refusing to restore without CONFIRM_RESTORE=yes" >&2
  exit 1
fi
if [ "$TARGET_DATABASE_URL" = "${DATABASE_URL:-}" ]; then
  echo "Refusing to restore into the source DATABASE_URL" >&2
  exit 1
fi
command -v pg_restore >/dev/null || { echo "pg_restore not found" >&2; exit 1; }
[ -f "$BACKUP_PATH/database.dump" ] || { echo "database.dump missing" >&2; exit 1; }
[ -f "$BACKUP_PATH/SHA256SUMS" ] || { echo "SHA256SUMS missing" >&2; exit 1; }

(cd "$BACKUP_PATH" && sha256sum -c SHA256SUMS)

# Verify the target is genuinely empty before any destructive restore.
TABLES="$(psql "$TARGET_DATABASE_URL" -Atqc "select count(*) from information_schema.tables where table_schema='public' and table_name not like 'pg_%';")"
if [ "$TABLES" != "0" ]; then
  echo "Target database is not empty ($TABLES tables). Refusing." >&2
  exit 1
fi

if [ -f "$BACKUP_PATH/manifest.txt" ]; then
  echo "Backup metadata:"
  sed 's/=.*/=<redacted>/' "$BACKUP_PATH/manifest.txt"
fi

pg_restore --no-owner --no-privileges --exit-on-error \
  --dbname="$TARGET_DATABASE_URL" "$BACKUP_PATH/database.dump"

if [ -f "$BACKUP_PATH/uploads.tar.gz" ]; then
  : "${RESTORE_UPLOAD_DIR:?RESTORE_UPLOAD_DIR is required when uploads.tar.gz exists}"
  mkdir -p "$RESTORE_UPLOAD_DIR"
  tar -xzf "$BACKUP_PATH/uploads.tar.gz" -C "$RESTORE_UPLOAD_DIR"
fi

echo "Restore complete. Verify login, permissions, page bodies, revisions, tasks, Wiki evidence and attachments before switching traffic."
