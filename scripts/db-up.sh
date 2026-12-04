#!/usr/bin/env bash
# Starts the test database with Docker and prints the DATABASE_URL to use.
set -euo pipefail
cd "$(dirname "$0")/.."
if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is not installed. Install Docker Desktop (macOS) or Docker Engine (Linux), or point DATABASE_URL at any Postgres 14+." >&2
  exit 1
fi
docker compose up -d --wait
echo
echo "Postgres is ready. Run the tests with:"
echo "  export DATABASE_URL=postgres://postgres:postgres@localhost:54329/postgres"
echo "  npm test"
