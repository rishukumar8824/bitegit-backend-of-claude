#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-./backups/postgres}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-7}"
TIMESTAMP="$(date +"%Y%m%d-%H%M%S")"

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is required"
  exit 1
fi

mkdir -p "$BACKUP_DIR"

OUTPUT_FILE="$BACKUP_DIR/bitegit-${TIMESTAMP}.sql.gz"

echo "Creating PostgreSQL backup at $OUTPUT_FILE"
pg_dump "$DATABASE_URL" | gzip > "$OUTPUT_FILE"

find "$BACKUP_DIR" -type f -name 'bitegit-*.sql.gz' -mtime +"$RETENTION_DAYS" -delete

echo "Backup completed"
