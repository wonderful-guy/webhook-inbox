# Starts the test database with Docker Desktop and prints the DATABASE_URL to use.
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Write-Error "Docker Desktop is not installed. Install it, or point DATABASE_URL at any Postgres 14+."
}
docker compose up -d --wait
Write-Host ""
Write-Host "Postgres is ready. Run the tests with:"
Write-Host '  $env:DATABASE_URL = "postgres://postgres:postgres@localhost:54329/postgres"'
Write-Host "  npm test"
