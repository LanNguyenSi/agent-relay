#!/usr/bin/env bats
# Tests for agent_relay_wait_for_health() in install.sh, the wait for the relay
# container to answer /health, and for the installer's use of it. A file of its
# own because the wait needs a docker shim that runs the probe as a container
# would, which the host-probe tests (curl/wget) have no use for.

INSTALL_SH="$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)/install.sh"

setup() {
  # Every run is bounded: the fixtures are relays that never answer.
  TIMEOUT_BIN="$(command -v timeout || command -v gtimeout)"
  WORK="$(mktemp -d)"
  HOST_BIN="${WORK}/host"
  CONTAINER_BIN="${WORK}/container"
  LOG="${WORK}/log"
  mkdir -p "$HOST_BIN" "$CONTAINER_BIN" "$LOG"
  ln -s "$(command -v date)" "${HOST_BIN}/date"
  ln -s "$(command -v sleep)" "${HOST_BIN}/sleep"
  ln -s "$TIMEOUT_BIN" "${CONTAINER_BIN}/timeout"
  ln -s "$(command -v sleep)" "${CONTAINER_BIN}/sleep"
}

teardown() {
  local pid
  if [ -f "${LOG}/pids" ]; then
    while read -r pid; do kill "$pid" 2>/dev/null || true; done < "${LOG}/pids"
  fi
  rm -rf "$WORK"
}

_shim() {
  local path="$1" body="$2"
  printf '#!%s\n%s\n' "$BASH" "$body" > "$path"
  chmod +x "$path"
}

# `docker exec agent-relay <cmd...>`: <cmd> runs "in the container", with the
# container's PATH and in a process group of its own, so ending the client from
# the host leaves it running, as with real Docker.
_docker_runs_in_container() {
  _shim "${HOST_BIN}/docker" "echo \"\$*\" >> '${LOG}/docker'
shift 2
set -m
PATH='${CONTAINER_BIN}' \"\$@\" &
wait \$!"
}

# The relay as the container's wget sees it.
_relay() {
  local body
  case "$1" in
    answers) body='exit 0' ;;
    late)    body='sleep 2; exit 0' ;;
    silent)  body='exec sleep 20' ;;
  esac
  _shim "${CONTAINER_BIN}/wget" "echo \$\$ >> '${LOG}/pids'
${body}"
}

_host_timeout() {
  rm -f "${HOST_BIN}/timeout"
  if [ "$1" = "present" ]; then ln -s "$TIMEOUT_BIN" "${HOST_BIN}/timeout"; fi
}

# Run the real function with only HOST_BIN on PATH.
_wait_for_health() {
  local window="$1"
  : > "${LOG}/docker"
  run "$TIMEOUT_BIN" -k 2 40 "$BASH" -c "
    INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
    PATH='${HOST_BIN}'
    start=\$(date +%s)
    rc=0
    agent_relay_wait_for_health 8222 ${window} || rc=\$?
    echo \"rc=\$rc\"
    echo \"elapsed=\$(( \$(date +%s) - start ))\"
  " 2>&1
  [ "$status" -eq 0 ]
  elapsed="${output##*elapsed=}"
}

# A Docker client that exits 0 after sending INT to the shell that waits for it,
# as Ctrl-C does.
_docker_interrupts() {
  _shim "${HOST_BIN}/docker" "kill -INT \"\$(< '${LOG}/shell')\"
exit 0"
}

_attempts() { wc -l < "${LOG}/docker" | tr -d '[:space:]'; }

_no_probe_left() {
  local pid
  while read -r pid; do
    ! kill -0 "$pid" 2>/dev/null || return 1
  done < "${LOG}/pids"
}

@test "wait: an answering relay passes with and without timeout on the host, probed under a limit inside the container" {
  _docker_runs_in_container
  _relay answers
  for host in present absent; do
    _host_timeout "$host"
    _wait_for_health 15
    [[ "$output" == *"rc=0"* ]]
    [[ "$output" =~ Health\ check\ passed\ \(took\ [01]s\) ]]
    [ "$(cat "${LOG}/docker")" = "exec agent-relay timeout 3 wget -qO- http://127.0.0.1:8222/health" ]
  done
}

@test "wait: a late answer inside the window passes and the success line names the seconds that passed" {
  _docker_runs_in_container
  _relay late
  _host_timeout present
  _wait_for_health 15
  [[ "$output" == *"rc=0"* ]]
  [[ "$output" =~ Health\ check\ passed\ \(took\ [23]s\) ]]
}

@test "wait: a silent relay ends every attempt inside the container and the wait ends with the window" {
  _docker_runs_in_container
  _relay silent
  for host in present absent; do
    _host_timeout "$host"
    : > "${LOG}/pids"
    _wait_for_health 6
    [[ "$output" == *"rc=1"* ]]
    # Two attempts of 3 s and two pauses of 1 s: not the 6 attempts that a
    # count of rounds would allow.
    [ "$(_attempts)" -eq 2 ]
    [ "$elapsed" -ge 6 ]
    [ "$elapsed" -le 11 ]
    _no_probe_left
  done
}

@test "wait: a Docker client that hangs is ended on the host" {
  _shim "${HOST_BIN}/docker" "echo \"\$*\" >> '${LOG}/docker'
echo \$\$ >> '${LOG}/pids'
exec sleep 20"
  _host_timeout present
  _wait_for_health 3
  [[ "$output" == *"rc=1"* ]]
  [ "$(_attempts)" -eq 1 ]
  [ "$elapsed" -le 12 ]
  _no_probe_left
}

@test "wait: Ctrl-C during an attempt exits 130 without a success line, with and without timeout on the host" {
  _docker_interrupts
  for host in present absent; do
    _host_timeout "$host"
    run "$TIMEOUT_BIN" -k 2 40 "$BASH" -c "
      INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
      PATH='${HOST_BIN}'
      echo \$\$ > '${LOG}/shell'
      agent_relay_wait_for_health 8222 15
      echo went-on
    " 2>&1
    [ "$status" -eq 130 ]
    [[ "$output" != *"Health check passed"* ]]
    [[ "$output" != *"went-on"* ]]
  done
}

# The trap ends with the wait: a later command that handles Ctrl-C itself and
# exits 0 leaves the installer running, as before the wait.
@test "wait: after the wait, passed or timed out, INT is handled as before it" {
  _shim "${HOST_BIN}/later" "kill -INT \"\$(< '${LOG}/shell')\"
exit 0"
  for row in "0 exit 0" "1 exit 1"; do
    _shim "${HOST_BIN}/docker" "echo \"\$*\" >> '${LOG}/docker'
${row#* }"
    _host_timeout present
    run "$TIMEOUT_BIN" -k 2 40 "$BASH" -c "
      INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
      PATH='${HOST_BIN}'
      echo \$\$ > '${LOG}/shell'
      rc=0
      agent_relay_wait_for_health 8222 1 || rc=\$?
      later
      echo \"went-on rc=\$rc\"
    " 2>&1
    [ "$status" -eq 0 ]
    [[ "$output" == *"went-on rc=${row%% *}"* ]]
  done
}

# The whole installer, non-root and port-only, with shims for everything it
# would change on the host. The clock shim moves 1 s per reading and the sleep
# shim returns at once, so the 15 s window passes without waiting.
# HANG=ps or HANG=logs makes that diagnostic call never return; HOST_TIMEOUT=absent
# runs the installer on a PATH that holds no `timeout`.
_install() {
  local refusals="$1" port="${2:-}" bin="${WORK}/install-bin"
  mkdir -p "$bin" "${WORK}/home"
  echo 0 > "${LOG}/clock"
  echo 0 > "${LOG}/execs"
  : > "${LOG}/sleeps"
  : > "${LOG}/docker"
  _shim "${bin}/id" '[ "$1" = "-u" ] && echo 1000 && exit 0
exec /usr/bin/id "$@"'
  _shim "${bin}/date" "n=\$(( \$(cat '${LOG}/clock') + 1 )); echo \$n > '${LOG}/clock'; echo \$n"
  _shim "${bin}/sleep" "echo \"\$*\" >> '${LOG}/sleeps'"
  _shim "${bin}/hostname" 'echo 192.0.2.1'
  # APPS_DIR=/apps needs no symlink; the shim drops the mkdir of /apps, the one
  # write that would leave WORK.
  _shim "${bin}/mkdir" 'a=(); for x in "$@"; do [ "$x" = /apps ] || a+=("$x"); done
exec /bin/mkdir "${a[@]}"'
  local hang="echo \$\$ >> '${LOG}/pids'; exec /bin/sleep 60" ps_hang=: logs_hang=:
  [ "${HANG:-}" != "ps" ] || ps_hang="$hang"
  [ "${HANG:-}" != "logs" ] || logs_hang="$hang"
  _shim "${bin}/docker" "case \"\$1\" in
  --version) echo 'Docker version 24.0.0, build abc123' ;;
  ps)        [ \"\$2\" = --filter ] || exit 0
             ${ps_hang}
             echo '  agent-relay: Up 1 second' ;;
  logs)      ${logs_hang}
             echo 'relay-log-line' ;;
  exec)      echo \"\$*\" >> '${LOG}/docker'
             n=\$(( \$(cat '${LOG}/execs') + 1 )); echo \$n > '${LOG}/execs'
             [ \$n -gt ${refusals} ] || exit 1 ;;
esac"
  local path="${bin}:${PATH}" d
  if [ "${HOST_TIMEOUT:-present}" = "present" ]; then
    ln -sf "$TIMEOUT_BIN" "${bin}/timeout"
  else
    rm -f "${bin}/timeout"
    mkdir -p "${WORK}/no-timeout"
    for d in /usr/bin /bin /usr/sbin /sbin; do ln -s "$d"/* "${WORK}/no-timeout/" 2>/dev/null || true; done
    rm -f "${WORK}/no-timeout/timeout"
    path="${bin}:${WORK}/no-timeout"
  fi
  run env -u RELAY_DOMAIN -u RELAY_BIND -u RELAY_REWRITE -u RELAY_FORCE_RECREATE -u TRAEFIK_EMAIL -u RELAY_PORT \
    PATH="$path" HOME="${WORK}/home" RELAY_DIR="${WORK}/relay" APPS_DIR=/apps RELAY_MODE=port-only ${port:+RELAY_PORT="$port"} \
    "$TIMEOUT_BIN" -k 2 40 "$BASH" "$INSTALL_SH" 2>&1
}

@test "installer: a relay that never answers fails the install after 15 s with the warning and the diagnostics" {
  [ "$(/usr/bin/id -u)" != "0" ] || skip "runs the whole installer; not as root"
  _install 1000
  [ "$status" -eq 1 ]
  [[ "$output" == *"Relay did not answer /health within 15s. Diagnostics:"* ]]
  [[ "$output" == *"agent-relay: Up 1 second"* ]]
  [[ "$output" == *"relay-log-line"* ]]
  [[ "$output" == *"Install finished but health check failed."* ]]
  [[ "$output" != *"agent-relay is ready"* ]]
  [ "$(cat "${LOG}/execs")" -eq 15 ]
}

@test "installer: a hanging docker ps or logs is ended after a failed health check, and without timeout on the host both run" {
  [ "$(/usr/bin/id -u)" != "0" ] || skip "runs the whole installer; not as root"
  local row start
  for row in "present ps" "present logs" "absent none"; do
    echo "row: $row"
    : > "${LOG}/pids"
    start="$(date +%s)"
    HOST_TIMEOUT="${row% *}" HANG="${row#* }" _install 1000
    [ "$status" -eq 1 ]
    # Each call is ended after 5 s; the rest leaves room for a slow machine.
    [ $(( $(date +%s) - start )) -lt 15 ]
    if [ "${row#* }" = "ps" ]; then
      [[ "$output" != *"agent-relay: Up 1 second"* ]]
    else
      [[ "$output" == *"agent-relay: Up 1 second"* ]]
    fi
    if [ "${row#* }" = "logs" ]; then
      [[ "$output" != *"relay-log-line"* ]]
    else
      [[ "$output" == *"relay-log-line"* ]]
    fi
    [[ "${output##*$'\n'}" == *"Install finished but health check failed. See logs above."* ]]
    _no_probe_left
  done
}

@test "installer: a refused connection is tried again after one second, and the answer completes the install" {
  [ "$(/usr/bin/id -u)" != "0" ] || skip "runs the whole installer; not as root"
  _install 2 9111
  [ "$status" -eq 0 ]
  [ "$(sort -u "${LOG}/docker")" = "exec agent-relay timeout 3 wget -qO- http://127.0.0.1:9111/health" ]
  [[ "$output" == *"Health check passed (took 3s)"* ]]
  [[ "$output" == *"agent-relay is ready"* ]]
  [ "$(cat "${LOG}/sleeps")" = "$(printf '1\n1')" ]
}
