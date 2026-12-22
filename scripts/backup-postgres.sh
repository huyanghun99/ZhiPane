#!/usr/bin/env bash
# Operational-level full backup: PostgreSQL dump + uploaded files + manifest.
# Run during a maintenance window with all app writers/workers stopped.
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${BACKUP_DIR:?BACKUP_DIR is required (persistent directory outside the app container)}"
: "${UPLOAD_DIR:=./data/uploads}"

command -v pg_dump >/dev/null || { echo "pg_dump not found" >&2; exit 1; }
command -v sha256sum >/dev/null || { echo "sha256sum not found" >&2; exit 1; }

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="${BACKUP_DIR%/}/zhipane-${STAMP}"
mkdir -p "$DEST"
trap 'echo "Backup FAILED; partial directory kept at $DEST" >&2' ERR

# Fail closed: never leave a success marker when any step fails.
pg_dump --format=custom --no-owner --no-privileges \
  --file="$DEST/database.dump" "$DATABASE_URL"

if [ -d "$UPLOAD_DIR" ]; then
  tar -czf "$DEST/uploads.tar.gz" -C "$UPLOAD_DIR" .
  echo "uploads" >> "$DEST/file-list.txt"
  tar -tzf "$DEST/uploads.tar.gz" >> "$DEST/file-list.txt"
else
  echo "WARNING: UPLOAD_DIR=$UPLOAD_DIR does not exist" >&2
fi

{
  echo "backup_time=$STAMP"
  echo "app_commit=${APP_COMMIT:-$(git rev-parse HEAD 2>/dev/null || echo unknown)}"
  echo "migration_version=${MIGRATION_VERSION:-$(ls apps/server/src/db/migrations/*.sql | sed 's#.*/##' | sort | tail -n1)}"
  echo "database_url_host=${DATABASE_URL#*@}"
  echo "upload_dir=$UPLOAD_DIR"
} > "$DEST/manifest.txt"

(cd "$DEST" && sha256sum database.dump uploads.tar.gz manifest.txt > SHA256SUMS 2>/dev/null || sha256sum database.dump manifest.txt > SHA256SUMS)
echo "ok" > "$DEST/STATUS"

echo "Backup complete: $DEST"
echo "Store APP_SECRET / AI API keys / DATABASE_URL credentials separately. Never include them in the archive."
