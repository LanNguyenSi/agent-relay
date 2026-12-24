#!/usr/bin/env bats
# Tests for the non-root install path in install.sh.
#
# All tests exercise the REAL install.sh via INSTALL_SH_SOURCE_ONLY=1:
# the source guard exposes agent_relay_detect_dirs() and
# agent_relay_check_greenfield_compat() without running the full installer
# (which requires Docker, VPS tools, etc.).  Mutations to install.sh will
# therefore be caught — inline re-implementations would not be.

INSTALL_SH="$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)/install.sh"

# ─── helpers ─────────────────────────────────────────────────────────────────

setup() {
  SHIM_DIR="$(mktemp -d)"
  FAKE_HOME="$(mktemp -d)"
}

teardown() {
  rm -rf "$SHIM_DIR" "$FAKE_HOME"
}

# Write minimal PATH shims for `id` and `docker`.
#   uid_val     numeric uid returned by `id -u`
#   docker_info "ok" = docker info exits 0; "fail" = exits 1
_make_shims() {
  local uid_val="$1" docker_info="$2"

  printf '#!/usr/bin/env bash\n[ "$1" = "-u" ] && echo %s && exit 0\nexec id "$@"\n' \
    "$uid_val" > "${SHIM_DIR}/id"

  if [ "$docker_info" = "ok" ]; then
    printf '#!/usr/bin/env bash\n[ "$1" = "info" ] && exit 0\ntrue\n' > "${SHIM_DIR}/docker"
  else
    printf '#!/usr/bin/env bash\n[ "$1" = "info" ] && exit 1\ntrue\n' > "${SHIM_DIR}/docker"
  fi

  chmod +x "${SHIM_DIR}/id" "${SHIM_DIR}/docker"
}

# Run a bash fragment in a subprocess with shims on PATH and a controlled HOME.
# The real install.sh is sourced under INSTALL_SH_SOURCE_ONLY=1 first, making
# agent_relay_detect_dirs() and agent_relay_check_greenfield_compat() available.
# stdout and stderr are merged so bats captures them in $output.
_run_with_shims() {
  local uid_val="$1" docker_info="$2" fragment="$3"
  _make_shims "$uid_val" "$docker_info"
  run bash -c "
    export PATH='${SHIM_DIR}:${PATH}'
    export HOME='${FAKE_HOME}'
    INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
    ${fragment}
  " 2>&1
}

# ─── agent_relay_detect_dirs tests ───────────────────────────────────────────

@test "root mode: NONROOT=0, RELAY_DIR=/opt/agent-relay, APPS_DIR=/home/deploy/apps" {
  _run_with_shims 0 "ok" "
    unset RELAY_DIR APPS_DIR
    agent_relay_detect_dirs
    echo \"NONROOT=\${NONROOT}\"
    echo \"RELAY_DIR=\${RELAY_DIR}\"
    echo \"APPS_DIR=\${APPS_DIR}\"
  "
  [ "$status" -eq 0 ]
  [[ "$output" =~ "NONROOT=0" ]]
  [[ "$output" =~ "RELAY_DIR=/opt/agent-relay" ]]
  [[ "$output" =~ "APPS_DIR=/home/deploy/apps" ]]
}

@test "non-root + docker accessible: NONROOT=1, RELAY_DIR and APPS_DIR under HOME" {
  _run_with_shims 1000 "ok" "
    unset RELAY_DIR APPS_DIR
    agent_relay_detect_dirs
    echo \"NONROOT=\${NONROOT}\"
    echo \"RELAY_DIR=\${RELAY_DIR}\"
    echo \"APPS_DIR=\${APPS_DIR}\"
  "
  [ "$status" -eq 0 ]
  [[ "$output" =~ "NONROOT=1" ]]
  [[ "$output" =~ "RELAY_DIR=${FAKE_HOME}/.local/share/agent-relay" ]]
  [[ "$output" =~ "APPS_DIR=${FAKE_HOME}/.local/share/agent-relay/apps" ]]
}

@test "non-root + docker inaccessible: exits non-zero with error about docker group" {
  _run_with_shims 1000 "fail" "
    unset RELAY_DIR APPS_DIR
    agent_relay_detect_dirs
  "
  [ "$status" -ne 0 ]
  [[ "$output" =~ "docker group" ]]
}

@test "env RELAY_DIR honoured in non-root mode (not overridden)" {
  _run_with_shims 1000 "ok" "
    RELAY_DIR=/custom/relay
    unset APPS_DIR
    agent_relay_detect_dirs
    echo \"RELAY_DIR=\${RELAY_DIR}\"
    echo \"APPS_DIR=\${APPS_DIR}\"
  "
  [ "$status" -eq 0 ]
  [[ "$output" =~ "RELAY_DIR=/custom/relay" ]]
  [[ "$output" =~ "APPS_DIR=${FAKE_HOME}/.local/share/agent-relay/apps" ]]
}

@test "env APPS_DIR honoured in non-root mode (not overridden)" {
  _run_with_shims 1000 "ok" "
    unset RELAY_DIR
    APPS_DIR=/custom/apps
    agent_relay_detect_dirs
    echo \"APPS_DIR=\${APPS_DIR}\"
  "
  [ "$status" -eq 0 ]
  [[ "$output" =~ "APPS_DIR=/custom/apps" ]]
}

# ─── agent_relay_check_greenfield_compat tests ───────────────────────────────

@test "greenfield mode + NONROOT=1: exits non-zero with clear requires-root message" {
  _run_with_shims 1000 "ok" "
    unset RELAY_DIR APPS_DIR
    agent_relay_detect_dirs
    RELAY_MODE=greenfield
    agent_relay_check_greenfield_compat
    echo 'should not reach here'
  "
  [ "$status" -ne 0 ]
  [[ "$output" =~ "requires root" ]]
}

@test "existing-traefik mode + NONROOT=1: passes greenfield compat check" {
  _run_with_shims 1000 "ok" "
    unset RELAY_DIR APPS_DIR
    agent_relay_detect_dirs
    RELAY_MODE=existing-traefik
    agent_relay_check_greenfield_compat
    echo 'passed greenfield gate'
  "
  [ "$status" -eq 0 ]
  [[ "$output" =~ "passed greenfield gate" ]]
}

@test "port-only mode + NONROOT=1: passes greenfield compat check" {
  _run_with_shims 1000 "ok" "
    unset RELAY_DIR APPS_DIR
    agent_relay_detect_dirs
    RELAY_MODE=port-only
    agent_relay_check_greenfield_compat
    echo 'passed greenfield gate'
  "
  [ "$status" -eq 0 ]
  [[ "$output" =~ "passed greenfield gate" ]]
}

# ─── agent_relay_validate_apps_dir ───────────────────────────────────────────
# APPS_DIR is written unquoted into the compose volume line. Both tables run
# install.sh itself with id and docker shims.

# <uid> <compose: ok|fail> <locale> <APPS_DIR, or "default" to leave it unset>
_install_with_apps_dir() {
  local uid="$1" compose="$2" locale="$3" apps="$4" rc=0
  local -a apps_env=(-u APPS_DIR)
  [ "$apps" = "default" ] || apps_env=("APPS_DIR=${apps}")
  _make_shims "$uid" ok
  [ "$compose" = "ok" ] || rc=1
  printf '#!/usr/bin/env bash\necho "$1" >> "%s"\n[ "$1" = "compose" ] && exit %s\nexit 0\n' \
    "${SHIM_DIR}/docker-calls" "$rc" > "${SHIM_DIR}/docker"
  : > "${SHIM_DIR}/docker-calls"
  run env "${apps_env[@]}" LC_ALL="$locale" PATH="${SHIM_DIR}:${PATH}" HOME="${INSTALL_HOME:-$FAKE_HOME}" \
    RELAY_DIR="${FAKE_HOME}/relay" RELAY_MODE=port-only bash "$INSTALL_SH" 2>&1
}

@test "installer: an APPS_DIR that would mount another directory is refused before Docker and before any write" {
  [ "$(id -u)" != "0" ] || skip "runs the whole installer; not as root"
  local w="${FAKE_HOME}/w" i value reason before
  local colon="contains a colon" ctrl="contains a line break or another control character"
  local utf8="is not valid UTF-8"
  local hash="has white space before '#'" dollar="before a letter, '_', '{' or" begin="does not begin with '/' or '.'"
  mkdir -p "$w"
  cd "$w"
  local -a rows=(
    "$w/a:b" "$colon"
    "$w/a\tb:c" "$colon"
    "$w/a"$'\n'"b" "$ctrl"
    "$w/a"$'\r'"b" "$ctrl"
    "$w/a"$'\001'"b" "$ctrl"
    "$w/a"$'\010'"b" "$ctrl"
    "$w/a"$'\033'"b" "$ctrl"
    "$w/a"$'\037'"b" "$ctrl"
    # U+0085, U+2028, U+2029
    "$w/a"$'\302\205'"b" "$ctrl"
    "$w/a"$'\342\200\250'"b" "$ctrl"
    "$w/a"$'\342\200\251'"b" "$ctrl"
    # Stray byte, cut-off sequence, overlong form, encoded surrogate.
    "$w/a"$'\377'"b" "$utf8"
    "$w/a"$'\303'"b" "$utf8"
    "$w/a"$'\342\200'"b" "$utf8"
    "$w/a"$'\300\257'"b" "$utf8"
    "$w/a"$'\355\240\200'"b" "$utf8"
    # Overlong with two, three and four bytes, above U+10FFFF, no lead byte, bad third byte.
    "$w/a"$'\301\201'"b" "$utf8"
    "$w/a"$'\340\200\200'"b" "$utf8"
    "$w/a"$'\360\200\200\200'"b" "$utf8"
    "$w/a"$'\364\220\200\200'"b" "$utf8"
    "$w/a"$'\365\200\200\200'"b" "$utf8"
    "$w/a"$'\342\200\300'"b" "$utf8"
    "$w/a #b" "$hash"
    "$w/a"$'\t'"#b" "$hash"
    "$w/a\$x" "$dollar"
    "$w/a\$Z" "$dollar"
    "$w/a\$_x" "$dollar"
    "$w/a\${x}" "$dollar"
    "$w/a\$\$" "$dollar"
    "apps" "$begin"
    "~/apps" "$begin"
    " $w/apps" "$begin"
  )
  before="$(find "$FAKE_HOME" | sort)"
  local locale
  for locale in C C.UTF-8; do
    for (( i = 0; i < ${#rows[@]}; i += 2 )); do
      value="${rows[i]}" reason="${rows[i+1]}"
      echo "row: $locale $(printf '%q' "$value")"
      _install_with_apps_dir 1000 ok "$locale" "$value"
      [ "$status" -ne 0 ]
      [[ "$output" == *"APPS_DIR="*"$reason"* ]]
      if [ "$reason" = "$ctrl" ]; then
        # Shown quoted: the character itself does not reach the terminal.
        [[ "$output" == *"APPS_DIR=\$'"* ]]
        [[ "$output" != *"$value"* ]]
      elif [ "$reason" = "$utf8" ]; then
        # Shown shell-quoted: assert the quoted form, not the raw bytes,
        # whose comparison against the output differs per locale.
        [[ "$output" == *"APPS_DIR=\$'"* ]]
      else
        [[ "$output" == *"APPS_DIR='${value}'"* ]]
      fi
      [[ "$output" != *"Docker already installed"* ]]
      [ "$(cat "${SHIM_DIR}/docker-calls")" = "info" ]
      [ "$(find "$FAKE_HOME" | sort)" = "$before" ]
    done
  done

  # The default built from HOME is checked as well.
  INSTALL_HOME="$w/h:x" _install_with_apps_dir 1000 ok C default
  [ "$status" -ne 0 ]
  [[ "$output" == *"APPS_DIR='$w/h:x/.local/share/agent-relay/apps' $colon"* ]]
  [ "$(find "$FAKE_HOME" | sort)" = "$before" ]
  # teardown removes the directory the test changed into.
  cd "$BATS_TEST_DIRNAME"
}

@test "installer: every other APPS_DIR is accepted and written into the compose file as it is" {
  local i uid locale value written
  local -a rows=(
    0 C default
    1000 C default
    1000 C "/srv/a b"
    1000 C "/srv/a  b"
    1000 C "/srv/a"$'\t'"b"
    1000 C "/srv/a"$'\177'"b"
    1000 C "/srv/Ümlaut-ä"
    1000 C.UTF-8 "/srv/Ümlaut-ä"
    # An ideographic space is white space to a UTF-8 locale on Linux, not to YAML.
    1000 C.UTF-8 "/srv/a"$'\343\200\200'"#b"
    # U+00C5, U+00E8, U+00A9, U+2026, U+2027: each shares bytes with U+0085, U+2028 or U+2029.
    1000 C $'/srv/\303\205-\303\250-\302\251-\342\200\246-\342\200\247'
    1000 C.UTF-8 $'/srv/\303\205-\303\250-\302\251-\342\200\246-\342\200\247'
    # Valid UTF-8 at the sequence boundaries: U+0080, U+07FF, U+0800,
    # U+D55C, U+D7FF, U+FFFD, U+40000, U+10FFFD.
    1000 C $'/srv/\302\200-\337\277-\340\240\200-\355\225\234-\355\237\277-\357\277\275-\361\200\200\200-\364\217\277\275'
    1000 C.UTF-8 $'/srv/\302\200-\337\277-\340\240\200-\355\225\234-\355\237\277-\357\277\275-\361\200\200\200-\364\217\277\275'
    1000 C $'/srv/a\360\237\230\200b'
    1000 C "/srv/it's"
    1000 C '/srv/a"b'
    1000 C '/srv/a\b'
    1000 C "/srv/a#b"
    1000 C "/srv/a&b;c"
    1000 C "/srv/a(b[c{d,e"
    1000 C "/srv/a%b@c~d"
    1000 C '/srv/a$'
    1000 C '/srv/a$1'
    1000 C '/srv/a$\b'
    1000 C "/srv/a\$'b"
    1000 C "/srv/apps/"
    1000 C "./apps"
  )
  for (( i = 0; i < ${#rows[@]}; i += 3 )); do
    uid="${rows[i]}" locale="${rows[i+1]}" value="${rows[i+2]}"
    echo "row: $uid $locale $(printf '%q' "$value")"
    # Compose is made to fail, so an accepted path stops right after Step 1,
    # before anything is written.
    _install_with_apps_dir "$uid" fail "$locale" "$value"
    [[ "$output" == *"Docker already installed"* ]]
    [[ "$output" == *"Docker Compose plugin not available"* ]]

    written="$value"
    if [ "$value" = "default" ]; then
      written=/home/deploy/apps
      [ "$uid" = "0" ] || written="${FAKE_HOME}/.local/share/agent-relay/apps"
    fi
    APPS_DIR_ROW="$written" LC_ALL="$locale" bash -c "
      INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
      APPS_DIR=\"\$APPS_DIR_ROW\" RELAY_MODE=port-only
      agent_relay_validate_apps_dir
      agent_relay_write_relay_compose '${FAKE_HOME}'
    "
    grep -qxF -- "      - ${written}:/apps" "${FAKE_HOME}/docker-compose.yml"
  done
}
