#!/usr/bin/env bats
# Log rotation on every compose file, the image HEALTHCHECK, and the production
# example's alignment with the installer (network name, required apps mount).
#
# install.sh is sourced with INSTALL_SH_SOURCE_ONLY=1, no Docker or root needed.
# `docker compose config` validation runs only when the compose plugin exists.

ROOT="$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
INSTALL_SH="${ROOT}/install.sh"

setup() {
  COMPOSE_DIR="$(mktemp -d)"
}

teardown() {
  rm -rf "$COMPOSE_DIR"
}

# Assert the four logging lines appear in order, with exact indentation.
_assert_logging_block() {
  local file="$1"
  grep -qxF '    logging:' "$file"
  grep -qxF '      driver: json-file' "$file"
  grep -qxF '        max-size: "10m"' "$file"
  grep -qxF '        max-file: "3"' "$file"
  # Order check: the block is contiguous.
  run grep -A4 -xF '    logging:' "$file"
  [ "$output" = '    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"' ]
}

# _write_relay <mode> <domain> <email> <ca>
_write_relay() {
  RELAY_MODE_FOR_TEST="$1" DOMAIN_FOR_TEST="$2" EMAIL_FOR_TEST="$3" CA_FOR_TEST="$4" \
    bash -c "
      INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
      RELAY_MODE=\"\$RELAY_MODE_FOR_TEST\"
      RELAY_DOMAIN=\"\$DOMAIN_FOR_TEST\"
      TRAEFIK_EMAIL=\"\$EMAIL_FOR_TEST\"
      TRAEFIK_CA=\"\$CA_FOR_TEST\"
      APPS_DIR=/home/deploy/apps
      RELAY_PORT=8222
      TRAEFIK_NETWORK=traefik-public
      TRAEFIK_CERTRESOLVER=letsencrypt
      agent_relay_write_relay_compose '${COMPOSE_DIR}'
    "
}

_write_traefik() {
  CA_FOR_TEST="$1" EMAIL_FOR_TEST="$2" \
    bash -c "
      INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
      TRAEFIK_EMAIL=\"\$EMAIL_FOR_TEST\"
      TRAEFIK_CA=\"\$CA_FOR_TEST\"
      agent_relay_write_traefik_compose '${COMPOSE_DIR}'
    "
}

_have_compose() {
  command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1
}

# ─── installer-written compose files ─────────────────────────────────────────

@test "greenfield relay compose has the log rotation block" {
  _write_relay greenfield relay.example.com admin@example.com letsencrypt
  _assert_logging_block "${COMPOSE_DIR}/docker-compose.yml"
}

@test "existing-traefik relay compose has the log rotation block" {
  _write_relay existing-traefik relay.example.com admin@example.com letsencrypt
  _assert_logging_block "${COMPOSE_DIR}/docker-compose.yml"
}

@test "port-only relay compose has the log rotation block" {
  _write_relay port-only "" "" ""
  _assert_logging_block "${COMPOSE_DIR}/docker-compose.yml"
}

@test "traefik compose (letsencrypt) has the log rotation block" {
  _write_traefik letsencrypt admin@example.com
  _assert_logging_block "${COMPOSE_DIR}/docker-compose.yml"
}

@test "traefik compose (self-signed) has the log rotation block" {
  _write_traefik self-signed ""
  _assert_logging_block "${COMPOSE_DIR}/docker-compose.yml"
}

@test "every installer-written compose validates with docker compose config" {
  _have_compose || skip "docker compose not available"
  touch "${COMPOSE_DIR}/.env"
  local mode
  for mode in greenfield existing-traefik port-only; do
    _write_relay "$mode" relay.example.com admin@example.com letsencrypt
    run docker compose -f "${COMPOSE_DIR}/docker-compose.yml" config -q
    [ "$status" -eq 0 ]
  done
  _write_traefik letsencrypt admin@example.com
  run docker compose -f "${COMPOSE_DIR}/docker-compose.yml" config -q
  [ "$status" -eq 0 ]
}

# ─── repo compose files ──────────────────────────────────────────────────────

@test "docker-compose.yml has the log rotation block" {
  _assert_logging_block "${ROOT}/docker-compose.yml"
}

@test "docker-compose.prod.example.yml has the log rotation block" {
  _assert_logging_block "${ROOT}/docker-compose.prod.example.yml"
}

@test "prod example joins the traefik-public network like the installer" {
  grep -qxF '      - traefik-public' "${ROOT}/docker-compose.prod.example.yml"
  grep -qxF '  traefik-public:' "${ROOT}/docker-compose.prod.example.yml"
  run grep -E '^      - traefik$|^  traefik:$' "${ROOT}/docker-compose.prod.example.yml"
  [ "$status" -ne 0 ]
}

# Every deploy hook can read what the relay container mounts, so SSH credentials
# are mounted only when the operator turns the commented line on.
@test "the shipped compose files mount no SSH directory; the mount is a commented line" {
  local file active
  for file in docker-compose.yml docker-compose.prod.example.yml; do
    echo "row: $file"
    active="$(grep -vE '^[[:space:]]*#' "${ROOT}/${file}")"
    [[ "$active" != *.ssh* ]]
    grep -qE '^      # - [^ ]+:/root/\.ssh:ro$' "${ROOT}/${file}"
  done
}

@test "prod example requires APPS_HOST_DIR for the apps mount" {
  grep -qF '      - ${APPS_HOST_DIR:?set APPS_HOST_DIR to the host directory of your app repos (see docs/operations.md)}:/apps' \
    "${ROOT}/docker-compose.prod.example.yml"
  run grep -F '/path/to/apps:/apps' "${ROOT}/docker-compose.prod.example.yml"
  [ "$status" -ne 0 ]
}

@test "prod example validates with APPS_HOST_DIR set and fails with the hint when unset" {
  _have_compose || skip "docker compose not available"
  cp "${ROOT}/docker-compose.prod.example.yml" "${COMPOSE_DIR}/docker-compose.yml"
  touch "${COMPOSE_DIR}/.env"
  run env APPS_HOST_DIR=/tmp/x docker compose -f "${COMPOSE_DIR}/docker-compose.yml" config -q
  [ "$status" -eq 0 ]
  run env -u APPS_HOST_DIR docker compose -f "${COMPOSE_DIR}/docker-compose.yml" config -q
  [ "$status" -ne 0 ]
  [[ "$output" == *"set APPS_HOST_DIR to the host directory of your app repos"* ]]
}

@test "dev docker-compose.yml validates with docker compose config" {
  _have_compose || skip "docker compose not available"
  # The compose file fails closed without AUTH_TOKEN, so the test sets it.
  run env AUTH_TOKEN=test-token docker compose -f "${ROOT}/docker-compose.yml" config -q
  [ "$status" -eq 0 ]
}

@test "dev compose has no dev-token fallback" {
  run grep -F 'dev-token' "${ROOT}/docker-compose.yml"
  [ "$status" -ne 0 ]
}

@test "dev compose fails closed on a missing AUTH_TOKEN" {
  grep -qF '      - AUTH_TOKEN=${AUTH_TOKEN:?set AUTH_TOKEN before starting the relay (see docs/operations.md)}' \
    "${ROOT}/docker-compose.yml"
}

@test "dev compose fails closed with the hint when AUTH_TOKEN is unset" {
  _have_compose || skip "docker compose not available"
  cp "${ROOT}/docker-compose.yml" "${COMPOSE_DIR}/docker-compose.yml"
  touch "${COMPOSE_DIR}/.env"
  run env -u AUTH_TOKEN docker compose -f "${COMPOSE_DIR}/docker-compose.yml" config -q
  [ "$status" -ne 0 ]
  [[ "$output" == *"set AUTH_TOKEN before starting the relay"* ]]
  run env AUTH_TOKEN=test-token docker compose -f "${COMPOSE_DIR}/docker-compose.yml" config -q
  [ "$status" -eq 0 ]
}

@test "dev compose mounts the host apps directory from APPS_HOST_DIR" {
  grep -qF '      - ${APPS_HOST_DIR:-./apps}:/apps' "${ROOT}/docker-compose.yml"
  run grep -F '${APPS_DIR:-./apps}:/apps' "${ROOT}/docker-compose.yml"
  [ "$status" -ne 0 ]
}

@test "dev compose keeps APPS_DIR as the in-container path" {
  grep -qxF '      - APPS_DIR=/apps' "${ROOT}/docker-compose.yml"
}

@test ".env.example keeps APPS_DIR=/apps and comments APPS_HOST_DIR" {
  grep -qxF 'APPS_DIR=/apps' "${ROOT}/.env.example"
  grep -qxF '# APPS_HOST_DIR=./apps' "${ROOT}/.env.example"
  run grep -xF 'APPS_HOST_DIR=./apps' "${ROOT}/.env.example"
  [ "$status" -ne 0 ]
}

# ─── Dockerfile HEALTHCHECK ──────────────────────────────────────────────────

# Reads the HEALTHCHECK command text (everything after " CMD ") from the
# Dockerfile, so the behaviour tests below run exactly what the image runs.
_healthcheck_cmd() {
  sed -n 's/^HEALTHCHECK.* CMD //p' "${ROOT}/Dockerfile"
}

# _probe_url <value>: runs that command with PORT set to <value> (the literal
# UNSET leaves it unset) and a stub wget first on PATH that records the URL it
# was called with, then prints that URL. The stub records its last argument,
# which is the probe URL.
_probe_url() {
  local cmd url_file value="$1" url
  cmd="$(_healthcheck_cmd)"
  [ -n "$cmd" ] || { echo "no HEALTHCHECK CMD line in the Dockerfile"; return 1; }
  url_file="${COMPOSE_DIR}/probe-url"
  mkdir -p "${COMPOSE_DIR}/stubbin"
  printf '%s\n' '#!/bin/sh' 'for a in "$@"; do url="$a"; done' 'printf "%s\n" "$url" > "$WGET_URL_FILE"' \
    > "${COMPOSE_DIR}/stubbin/wget"
  chmod +x "${COMPOSE_DIR}/stubbin/wget"
  rm -f "$url_file"
  if [ "$value" = "UNSET" ]; then
    env -u PORT PATH="${COMPOSE_DIR}/stubbin:${PATH}" WGET_URL_FILE="$url_file" sh -c "$cmd"
  else
    env PORT="$value" PATH="${COMPOSE_DIR}/stubbin:${PATH}" WGET_URL_FILE="$url_file" sh -c "$cmd"
  fi
  [ -f "$url_file" ] || { echo "the healthcheck command never called wget"; return 1; }
  url="$(cat "$url_file")"
  printf '%s\n' "$url"
}

@test "Dockerfile declares the HEALTHCHECK against /health" {
  grep -qxF 'HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --start-interval=2s --retries=3 CMD p=${PORT:-}; [ -n "$(printf '"'"'%s'"'"' "$p" | tr -d '"'"' \t\n\r'"'"')" ] || p=8222; wget -qO- "http://127.0.0.1:$p/health" >/dev/null || exit 1' \
    "${ROOT}/Dockerfile"
}

@test "HEALTHCHECK probes 8222 when PORT is unset" {
  url="$(_probe_url UNSET)"
  echo "probed: $url"
  [ "$url" = "http://127.0.0.1:8222/health" ]
}

@test "HEALTHCHECK probes 8222 for an empty PORT" {
  url="$(_probe_url '')"
  echo "probed: $url"
  [ "$url" = "http://127.0.0.1:8222/health" ]
}

@test "HEALTHCHECK probes 8222 for a spaces-only PORT" {
  url="$(_probe_url '   ')"
  echo "probed: $url"
  [ "$url" = "http://127.0.0.1:8222/health" ]
}

@test "HEALTHCHECK probes 8222 for a tab-only PORT" {
  url="$(_probe_url "$(printf '\t')")"
  echo "probed: $url"
  [ "$url" = "http://127.0.0.1:8222/health" ]
}

@test "HEALTHCHECK probes 8222 for a CR/LF-only PORT" {
  url="$(_probe_url "$(printf ' \r\n')")"
  echo "probed: $url"
  [ "$url" = "http://127.0.0.1:8222/health" ]
}

@test "HEALTHCHECK probes a plain-digits PORT as is" {
  url="$(_probe_url '9000')"
  echo "probed: $url"
  [ "$url" = "http://127.0.0.1:9000/health" ]
}

@test ".env.example ships AUTH_TOKEN empty (no public placeholder token)" {
  grep -qxF 'AUTH_TOKEN=' "${ROOT}/.env.example"
  run grep -E '^AUTH_TOKEN=.+' "${ROOT}/.env.example"
  [ "$status" -ne 0 ]
}

@test "dev compose fails closed on an empty AUTH_TOKEN" {
  _have_compose || skip "docker compose not available"
  run env AUTH_TOKEN= docker compose -f "${ROOT}/docker-compose.yml" config -q
  [ "$status" -ne 0 ]
  [[ "$output" == *"set AUTH_TOKEN before starting the relay"* ]]
}
