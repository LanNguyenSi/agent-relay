#!/usr/bin/env bats
# Tests for agent_relay_write_env in install.sh (mode and re-run key merge), and
# for the token a whole installer run uses (preset AUTH_TOKEN, a .env behind a
# byte order mark).
# The real install.sh is sourced via INSTALL_SH_SOURCE_ONLY=1, or run whole with
# id, docker, mkdir and hostname shims.

INSTALL_SH="$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)/install.sh"

setup() {
  RELAY_DIR="$(mktemp -d)"
  chmod 755 "$RELAY_DIR"
  WORK="$(mktemp -d)"
  # A token in the developer's shell would be a preset one.
  unset AUTH_TOKEN
}

teardown() {
  rm -rf "$RELAY_DIR" "$WORK"
}

# Run agent_relay_write_env under umask 022 (the typical root default).
_write_env() {
  run bash -c "
    umask 022
    INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
    AUTH_TOKEN=tok123
    RELAY_PORT=8222
    agent_relay_write_env '${RELAY_DIR}'
  " 2>&1
  [ "$status" -eq 0 ]
}

# Portable file mode (octal): GNU stat first (on Linux `stat -f` reports the
# filesystem instead of failing), then BSD.
_mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }

@test "env: first install writes the three managed keys with mode 600" {
  _write_env
  [ "$(_mode "$RELAY_DIR/.env")" = "600" ]
  [ "$(cat "$RELAY_DIR/.env")" = "$(printf 'AUTH_TOKEN=tok123\nAPPS_DIR=/apps\nPORT=8222')" ]
}

@test "env: RELAY_DIR is mode 700" {
  _write_env
  [ "$(_mode "$RELAY_DIR")" = "700" ]
}

@test "env: re-run over an existing mode 644 file ends at mode 600" {
  printf 'AUTH_TOKEN=tok123\nAPPS_DIR=/apps\nPORT=8222\n' > "$RELAY_DIR/.env"
  chmod 644 "$RELAY_DIR/.env"
  _write_env
  [ "$(_mode "$RELAY_DIR/.env")" = "600" ]
}

@test "env: re-run over an empty old file writes the three keys" {
  : > "$RELAY_DIR/.env"
  _write_env
  [ "$(cat "$RELAY_DIR/.env")" = "$(printf 'AUTH_TOKEN=tok123\nAPPS_DIR=/apps\nPORT=8222')" ]
}

@test "env: re-run over an old file with only managed keys adds nothing" {
  printf 'AUTH_TOKEN=tok123\nAPPS_DIR=/apps\nPORT=8222\n' > "$RELAY_DIR/.env"
  _write_env
  [ "$(cat "$RELAY_DIR/.env")" = "$(printf 'AUTH_TOKEN=tok123\nAPPS_DIR=/apps\nPORT=8222')" ]
}

@test "env: re-run keeps custom keys, comments and blank lines in order" {
  printf 'AUTH_TOKEN=tok123\n# my note\nFOO=bar\n\nBAZ=a=b\nAPPS_DIR=/apps\nPORT=8222\nLAST=1\n' > "$RELAY_DIR/.env"
  _write_env
  [ "$(cat "$RELAY_DIR/.env")" = "$(printf '# my note\nFOO=bar\n\nBAZ=a=b\nLAST=1\nAUTH_TOKEN=tok123\nAPPS_DIR=/apps\nPORT=8222')" ]
}

@test "env: duplicate managed keys in the old file are dropped, installer value wins" {
  printf 'PORT=9999\nAPPS_DIR=/srv/apps\nAUTH_TOKEN=old\nFOO=bar\nPORT=1111\n' > "$RELAY_DIR/.env"
  _write_env
  [ "$(cat "$RELAY_DIR/.env")" = "$(printf 'FOO=bar\nAUTH_TOKEN=tok123\nAPPS_DIR=/apps\nPORT=8222')" ]
  [ "$(grep -c '^PORT=' "$RELAY_DIR/.env")" = "1" ]
  [ "$(grep -c '^APPS_DIR=' "$RELAY_DIR/.env")" = "1" ]
}


# Count lines that set a managed key in any form compose accepts.
_count_key() {
  grep -cE "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*[=:]" "$RELAY_DIR/.env"
}

@test "env: 'export KEY=' forms of managed keys are dropped, installer value is the only one" {
  printf 'export PORT=9999\nexport APPS_DIR=/srv\nexport AUTH_TOKEN=evil\nFOO=bar\n' > "$RELAY_DIR/.env"
  _write_env
  [ "$(cat "$RELAY_DIR/.env")" = "$(printf 'FOO=bar\nAUTH_TOKEN=tok123\nAPPS_DIR=/apps\nPORT=8222')" ]
  [ "$(_count_key PORT)" = "1" ]
  [ "$(_count_key APPS_DIR)" = "1" ]
  [ "$(_count_key AUTH_TOKEN)" = "1" ]
}

@test "env: 'KEY = value' with spaces around = is dropped" {
  printf 'PORT = 9999\nAPPS_DIR\t= /srv\nFOO=bar\n' > "$RELAY_DIR/.env"
  _write_env
  [ "$(cat "$RELAY_DIR/.env")" = "$(printf 'FOO=bar\nAUTH_TOKEN=tok123\nAPPS_DIR=/apps\nPORT=8222')" ]
  [ "$(_count_key PORT)" = "1" ]
  [ "$(_count_key APPS_DIR)" = "1" ]
}

@test "env: leading-space managed key is dropped" {
  printf '  AUTH_TOKEN=evil\n  PORT=9999\nFOO=bar\n' > "$RELAY_DIR/.env"
  _write_env
  [ "$(cat "$RELAY_DIR/.env")" = "$(printf 'FOO=bar\nAUTH_TOKEN=tok123\nAPPS_DIR=/apps\nPORT=8222')" ]
  [ "$(_count_key AUTH_TOKEN)" = "1" ]
}

@test "env: managed keys come last so last-wins parsing yields the installer values" {
  printf 'FOO=bar\nPORT:9999\n' > "$RELAY_DIR/.env"
  _write_env
  [ "$(tail -n 3 "$RELAY_DIR/.env")" = "$(printf 'AUTH_TOKEN=tok123\nAPPS_DIR=/apps\nPORT=8222')" ]
}

@test "env: two AUTH_TOKEN lines: the last one is read back, written once" {
  printf 'AUTH_TOKEN=first\nFOO=bar\nexport AUTH_TOKEN = second \n' > "$RELAY_DIR/.env"
  run bash -c "
    INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
    AUTH_TOKEN=\$(agent_relay_resolve_token '${RELAY_DIR}' 2>/dev/null)
    RELAY_PORT=8222
    agent_relay_write_env '${RELAY_DIR}'
  " 2>&1
  [ "$status" -eq 0 ]
  [ "$(_count_key AUTH_TOKEN)" = "1" ]
  grep -qx 'AUTH_TOKEN=second' "$RELAY_DIR/.env"
}

_resolve() {
  run bash -c "
    INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
    agent_relay_resolve_token '${RELAY_DIR}' 2>/dev/null
  "
  [ "$status" -eq 0 ]
}

@test "resolve_token: plain AUTH_TOKEN line is read back" {
  printf 'AUTH_TOKEN=keepme\nFOO=bar\n' > "$RELAY_DIR/.env"
  _resolve
  [ "$output" = "keepme" ]
}

@test "resolve_token: 'export AUTH_TOKEN =' form is read back" {
  printf 'export AUTH_TOKEN = keepme\n' > "$RELAY_DIR/.env"
  _resolve
  [ "$output" = "keepme" ]
}

@test "resolve_token: two lines, the last wins" {
  printf 'AUTH_TOKEN=first\nAUTH_TOKEN=last\n' > "$RELAY_DIR/.env"
  _resolve
  [ "$output" = "last" ]
}

@test "resolve_token: no .env generates a non-empty token" {
  _resolve
  [ -n "$output" ]
  [ "${#output}" -eq 64 ]
}

@test "resolve_token: .env without AUTH_TOKEN, and empty value, generate a token" {
  printf 'FOO=bar\n' > "$RELAY_DIR/.env"
  _resolve
  [ "${#output}" -eq 64 ]
  printf 'AUTH_TOKEN=\n' > "$RELAY_DIR/.env"
  _resolve
  [ "${#output}" -eq 64 ]
}

# Set `seen` to the AUTH_TOKEN value `docker compose config` reads from the
# current $RELAY_DIR/.env. Skipped without docker compose.
_compose_value() {
  command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 || skip "docker compose not available"
  printf 'services:\n  x:\n    image: busybox\n    env_file: .env\n' > "$RELAY_DIR/c.yml"
  run docker compose -f "$RELAY_DIR/c.yml" config
  [ "$status" -eq 0 ]
  seen="$(printf '%s\n' "$output" | sed -n 's/^ *AUTH_TOKEN: *//p')"
  dq=0
  case "$seen" in '"'*'"') dq=1 ;; esac
  seen="${seen#\"}"; seen="${seen%\"}"
  seen="${seen#\'}"; seen="${seen%\'}"
  if [ "$dq" = 1 ]; then
    # YAML escapes a real tab as \t inside double quotes; the only control
    # character these tests put in a token is the tab.
    seen="${seen//\\t/$'\t'}"
  fi
  # `config` prints a literal `$` as `$$`.
  seen="${seen//\$\$/\$}"
}

# Assert compose reads $1 as the AUTH_TOKEN of the current $RELAY_DIR/.env.
_compose_sees_token() {
  _compose_value
  [ "$seen" = "$1" ]
}

# resolve_token returns the RAW value of the existing line (only `export `,
# spaces around `=` and trailing space are normalised), quotes and comment kept.
@test "resolve_token: double-quoted value is returned raw" {
  printf 'AUTH_TOKEN="qtok"\n' > "$RELAY_DIR/.env"
  _resolve
  [ "$output" = '"qtok"' ]
}

@test "resolve_token: single-quoted value is returned raw" {
  printf "AUTH_TOKEN='stok'\n" > "$RELAY_DIR/.env"
  _resolve
  [ "$output" = "'stok'" ]
}

@test "resolve_token: trailing comment is kept in the raw value" {
  printf 'AUTH_TOKEN=ctok # note\n' > "$RELAY_DIR/.env"
  _resolve
  [ "$output" = 'ctok # note' ]
}

@test "resolve_token: export form with spaces around = and trailing space is normalised, quotes kept" {
  printf 'export AUTH_TOKEN =  "a b"  \n' > "$RELAY_DIR/.env"
  _resolve
  [ "$output" = '"a b"' ]
}

@test "resolve_token: mismatched quote is returned raw" {
  printf 'AUTH_TOKEN="mismatch\n' > "$RELAY_DIR/.env"
  _resolve
  [ "$output" = '"mismatch' ]
}

# Re-run twice: the written AUTH_TOKEN line is byte-identical to the original
# line value both times, and compose reads the same value from the original
# file and from each rewritten file. $1 is the value after `AUTH_TOKEN=`; an
# empty $1 means no .env at all (generated token).
_rerun() {
  run bash -c "
    umask 022
    INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
    AUTH_TOKEN=\$(agent_relay_resolve_token '${RELAY_DIR}' 2>/dev/null)
    RELAY_PORT=8222
    agent_relay_write_env '${RELAY_DIR}'
  "
  [ "$status" -eq 0 ]
}

_assert_rerun_stable() {
  local raw="$1" before_seen
  if [ -n "$raw" ]; then
    printf 'AUTH_TOKEN=%s\n' "$raw" > "$RELAY_DIR/.env"
    _compose_value
    before_seen="$seen"
  else
    _rerun
    raw="$(sed -n 's/^AUTH_TOKEN=//p' "$RELAY_DIR/.env")"
    [ "${#raw}" -eq 64 ]
    _compose_value
    before_seen="$seen"
  fi
  local i
  for i in 1 2; do
    _rerun
    [ "$(grep -c '^AUTH_TOKEN=' "$RELAY_DIR/.env")" = "1" ]
    grep -Fqx "AUTH_TOKEN=$raw" "$RELAY_DIR/.env"
    _compose_value
    [ "$seen" = "$before_seen" ]
  done
}

@test "re-run: plain token line is byte-identical, twice" {
  _assert_rerun_stable 'tok123'
}

@test "re-run: generated hex token line is byte-identical, twice" {
  _assert_rerun_stable ''
}

@test "re-run: \"a #b\" line is byte-identical, twice" {
  _assert_rerun_stable '"a #b"'
}

@test "re-run: \" lead\" line is byte-identical, twice" {
  _assert_rerun_stable '" lead"'
}

@test "re-run: 'x\"y' line is byte-identical, twice" {
  _assert_rerun_stable "'x\"y'"
}

@test "re-run: \"p=q\" line is byte-identical, twice" {
  _assert_rerun_stable '"p=q"'
}

@test "re-run: 'a\$b' line is byte-identical, twice" {
  _assert_rerun_stable "'a\$b'"
}

@test "re-run: \"a\\\\b'c\" line is byte-identical, twice" {
  _assert_rerun_stable "\"a\\\\b'c\""
}

@test "re-run: \"to'k\" line is byte-identical, twice" {
  _assert_rerun_stable "\"to'k\""
}

@test "re-run: unquoted trailing comment line is byte-identical, twice" {
  _assert_rerun_stable 'tok # note'
}

@test "re-run: tab before # line is byte-identical, twice" {
  _assert_rerun_stable $'a\t#c'
}

@test "write_env: the AUTH_TOKEN value is written exactly as given, never quoted" {
  run env AUTH_TOKEN=$'x\'y"z\\w #q' RELAY_PORT=8222 bash -c "
    INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
    agent_relay_write_env '${RELAY_DIR}'
  "
  [ "$status" -eq 0 ]
  grep -Fqx 'AUTH_TOKEN=x'\''y"z\w #q' "$RELAY_DIR/.env"
}

# agent_relay_display_token: $1 raw value, $2 the banner value; when compose
# accepts the line it must read the same value as the banner shows.
_display() {
  run bash -c "
    INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
    agent_relay_display_token \"\$1\"
  " _ "$1"
  [ "$status" -eq 0 ]
  [ "$output" = "$2" ]
  printf 'AUTH_TOKEN=%s\n' "$1" > "$RELAY_DIR/.env"
  _compose_sees_token "$2"
}

@test "display_token: plain token" {
  _display 'tok123' 'tok123'
}

@test "display_token: double-quoted value loses its quotes, keeps # and space" {
  _display '"a #b"' 'a #b'
}

@test "display_token: double-quoted leading space is kept" {
  _display '" lead"' ' lead'
}

@test "display_token: single-quoted value keeps a double quote" {
  _display "'x\"y'" 'x"y'
}

@test "display_token: = inside quotes" {
  _display '"p=q"' 'p=q'
}

@test "display_token: single quotes are literal, \$ stays" {
  _display "'a\$b'" 'a$b'
}

@test "display_token: double quotes unescape backslash pairs" {
  _display "\"a\\\\b'c\"" "a\\b'c"
}

@test "display_token: single quote inside double quotes" {
  _display "\"to'k\"" "to'k"
}

@test "display_token: unquoted trailing comment stripped" {
  _display 'tok # note' 'tok'
}

@test "display_token: quoted value plus trailing comment" {
  _display '"qtok" # note' 'qtok'
}

@test "display_token: tab before # is part of the value" {
  _display $'a\t#c' $'a\t#c'
}

@test "display_token: # without a leading space is part of the value" {
  _display 'tok#nocomment' 'tok#nocomment'
}

@test "display_token: escaped quote and dollar inside double quotes" {
  _display '"a\"b\$c"' 'a"b$c'
}

@test "display_token: mismatched quote is left alone" {
  run bash -c "
    INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
    agent_relay_display_token '\"mismatch'
  "
  [ "$status" -eq 0 ]
  [ "$output" = '"mismatch' ]
}

@test "env: symlink at .env is replaced by a regular 600 file, target untouched, no temp files left" {
  printf 'SECRET=target\n' > "$RELAY_DIR/target"
  chmod 644 "$RELAY_DIR/target"
  ln -s "$RELAY_DIR/target" "$RELAY_DIR/.env"
  _write_env
  [ ! -L "$RELAY_DIR/.env" ]
  [ -f "$RELAY_DIR/.env" ]
  [ "$(_mode "$RELAY_DIR/.env")" = "600" ]
  [ "$(cat "$RELAY_DIR/target")" = "SECRET=target" ]
  [ "$(_mode "$RELAY_DIR/target")" = "644" ]
  _write_env
  [ -z "$(ls -A "$RELAY_DIR" | grep '^\.env\.')" ]
}

@test "install.sh main flow calls agent_relay_resolve_token and agent_relay_write_env after the source-only guard" {
  body="$(sed -n '/^if \[ "\${INSTALL_SH_SOURCE_ONLY:-}" = "1" \]/,$p' "$INSTALL_SH")"
  echo "$body" | grep -qE '^AUTH_TOKEN="\$\(agent_relay_resolve_token "\$RELAY_DIR"\)"$'
  echo "$body" | grep -qE '^agent_relay_write_env "\$RELAY_DIR"$'
}

# The length check stands in the main flow before the first line that installs,
# creates or starts something: the Docker install of Step 1 (the earliest of the
# three lines the grep below lists). If the check moved below any of them, the
# test fails.
@test "install.sh checks the token length before the first change on the host" {
  body="$(sed -n '/^if \[ "\${INSTALL_SH_SOURCE_ONLY:-}" = "1" \]/,$p' "$INSTALL_SH")"
  guard_line="$(echo "$body" | grep -nE '^agent_relay_check_existing_token_length "\$RELAY_DIR"$' | head -n1 | cut -d: -f1)"
  change_line="$(echo "$body" | grep -nE '^  curl -fsSL https://get\.docker\.com \| bash$|^agent_relay_bootstrap_traefik "/opt/traefik"$|^mkdir -p "\$RELAY_DIR" "\$APPS_DIR"$' | head -n1 | cut -d: -f1)"
  [ -n "$guard_line" ] && [ -n "$change_line" ]
  [ "$guard_line" -lt "$change_line" ]
}

# agent_relay_check_existing_token_length: reads the AUTH_TOKEN of an existing
# <relay_dir>/.env itself and refuses a compose-read value shorter than 32
# characters. The message names AUTH_TOKEN and the 32 minimum and how to replace
# it, and never echoes the token.
_check_len() {
  run bash -c "
    INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
    agent_relay_check_existing_token_length '${RELAY_DIR}'
  " 2>&1
}

@test "check_existing_token_length: no .env passes (fresh install)" {
  _check_len
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "check_existing_token_length: .env without a token line passes (token is generated later)" {
  printf 'APPS_DIR=/apps\nPORT=8222\n' > "$RELAY_DIR/.env"
  _check_len
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "check_existing_token_length: refuses a 31-character token without touching the file" {
  printf 'AUTH_TOKEN=%s\n' "$(printf 'q%.0s' $(seq 1 31))" > "$RELAY_DIR/.env"
  cp "$RELAY_DIR/.env" "${RELAY_DIR}/before"
  _check_len
  [ "$status" -ne 0 ]
  [[ "$output" == *"AUTH_TOKEN"* ]]
  [[ "$output" == *"${RELAY_DIR}/.env"* ]]
  [[ "$output" == *"31 characters"* ]]
  [[ "$output" == *"at least 32"* ]]
  [[ "$output" == *"openssl rand -hex 32"* ]]
  [[ "$output" == *"Nothing was written or started"* ]]
  # The token value is never printed. The message does name the file, whose path
  # is a random temp directory, so the path is removed first and no marker
  # character may be left.
  local without_path="${output//$RELAY_DIR/}"
  [[ "$without_path" != *q* ]]
  cmp "$RELAY_DIR/.env" "${RELAY_DIR}/before"
}

@test "check_existing_token_length: accepts a 32-character token (the minimum)" {
  printf 'AUTH_TOKEN=%s\n' "$(printf 'r%.0s' $(seq 1 32))" > "$RELAY_DIR/.env"
  _check_len
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "check_existing_token_length: accepts a 64-character hex token as generated" {
  printf 'AUTH_TOKEN=%s\n' "$(printf 's%.0s' $(seq 1 64))" > "$RELAY_DIR/.env"
  _check_len
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "check_existing_token_length: measures the compose-read value, not the raw line" {
  # A 30-char value wrapped in quotes plus a trailing comment: compose reads 30
  # characters, so it is refused even though the line is longer than 32.
  printf 'AUTH_TOKEN="%s" # note\n' "$(printf 't%.0s' $(seq 1 30))" > "$RELAY_DIR/.env"
  _check_len
  [ "$status" -ne 0 ]
  [[ "$output" == *"30 characters"* ]]
  # The same shape with 32 characters read by compose is accepted.
  printf 'AUTH_TOKEN="%s" # note\n' "$(printf 't%.0s' $(seq 1 32))" > "$RELAY_DIR/.env"
  _check_len
  [ "$status" -eq 0 ]
}

@test "check_existing_token_length: an unreadable .env stops the run" {
  printf 'AUTH_TOKEN=%s\n' "$(printf 'u%.0s' $(seq 1 40))" > "$RELAY_DIR/.env"
  chmod 000 "$RELAY_DIR/.env"
  # Running as root (CI containers) reads it anyway; skip the mode then.
  if [ "$(id -u)" -eq 0 ]; then skip; fi
  _check_len
  [ "$status" -ne 0 ]
  [[ "$output" == *"cannot read"* ]]
}

@test "check_existing_token_length: refuses a line whose length cannot be judged from the file" {
  local a32 value
  a32="$(printf 'v%.0s' $(seq 1 32))"
  local rows=(
    "${a32}\$HOME"
    "${a32}\${HOME}"
    "\"${a32}\${HOME}\""
    "${a32}\\n"
    "\"${a32}\\t\""
    "\"${a32}\\\"\""
    "${a32}"$'\xc3\xa4'
    "'${a32}"$'\xc3\xa4'"'"
    "${a32}"$'\t'"x"
    "\"${a32}"
    "'${a32}"
    "'${a32}\\'"
    "\"vvv\"${a32}"
    "'vvv'${a32}"
  )
  for value in "${rows[@]}"; do
    printf 'AUTH_TOKEN=%s\n' "$value" > "$RELAY_DIR/.env"
    cp "$RELAY_DIR/.env" "${RELAY_DIR}/before"
    _check_len
    echo "row: $value -> $status $output"
    [ "$status" -ne 0 ]
    [[ "$output" == *"cannot be checked"* ]]
    [[ "$output" == *"openssl rand -hex 32"* ]]
    [[ "$output" == *"single quotes"* ]]
    [[ "${output//$RELAY_DIR/}" != *vvv* ]]
    cmp "$RELAY_DIR/.env" "${RELAY_DIR}/before"
  done
}

# GNU grep in a UTF-8 locale drops a line with such a byte ("binary file
# matches"), which would read as no token at all and replace it.
@test "check_existing_token_length: an invalid byte in a UTF-8 locale does not hide the token" {
  printf 'AUTH_TOKEN=%s\xe4\n' "$(printf 'v%.0s' $(seq 1 32))" > "$RELAY_DIR/.env"
  export LC_ALL=C.UTF-8
  _check_len
  [ "$status" -ne 0 ]
  [[ "$output" == *"cannot be checked"* ]]
}

@test "check_existing_token_length: accepts the shapes whose length the file shows" {
  local a32 value
  a32="$(printf 'w%.0s' $(seq 1 32))"
  local rows=(
    "${a32}"
    "\"${a32}\""
    "'${a32}'"
    "'${a32}\$HOME\${X}'"
    "'${a32}\\n'"
    "\"${a32}\" # costs \$5 \\o/"
    "${a32} # costs \$5 \\o/"
    "'${a32}' # it's \$5"
  )
  for value in "${rows[@]}"; do
    printf 'AUTH_TOKEN=%s\n' "$value" > "$RELAY_DIR/.env"
    _check_len
    echo "row: $value -> $status $output"
    [ "$status" -eq 0 ]
    [ -z "$output" ]
  done
}

@test "install.sh banners print the compose-read token, not the raw .env value" {
  body="$(sed -n '/^if \[ "\${INSTALL_SH_SOURCE_ONLY:-}" = "1" \]/,$p' "$INSTALL_SH")"
  [ "$(echo "$body" | grep -cF '"$(agent_relay_display_token "$AUTH_TOKEN")"')" -eq 2 ]
  echo "$body" | grep -qF "printf '  Token: %b%s%b\\n'"
  echo "$body" | grep -qF "printf '    Relay Token: %s\\n'"
  # No banner prints the raw value.
  ! echo "$body" | grep -qE '(echo|printf).*\$\{?AUTH_TOKEN\}?[^"]'
}

@test "env: docker compose sees the installer values (skipped without docker compose)" {
  command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 || skip "docker compose not available"
  printf 'export PORT=9999\nAPPS_DIR = /srv\n  AUTH_TOKEN=evil\nFOO=bar\n' > "$RELAY_DIR/.env"
  _write_env
  printf 'services:\n  x:\n    image: busybox\n    env_file: .env\n' > "$RELAY_DIR/c.yml"
  run docker compose -f "$RELAY_DIR/c.yml" config
  [ "$status" -eq 0 ]
  echo "$output" | grep -q 'AUTH_TOKEN: tok123'
  echo "$output" | grep -q 'APPS_DIR: /apps'
  echo "$output" | grep -q 'PORT: "8222"'
}

@test "env: an unreadable existing .env stops the run and is left untouched" {
  [ "$(id -u)" -ne 0 ] || skip "root can read a mode 000 file"
  printf 'AUTH_TOKEN=keep\nCUSTOM=1\n' > "$RELAY_DIR/.env"
  chmod 000 "$RELAY_DIR/.env"
  run bash -c "
    INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
    agent_relay_resolve_token '${RELAY_DIR}'
  "
  [ "$status" -ne 0 ]
  [[ "$output" == *"cannot read"* ]]
  run bash -c "
    INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
    AUTH_TOKEN=new RELAY_PORT=8222
    agent_relay_write_env '${RELAY_DIR}'
  "
  [ "$status" -ne 0 ]
  [[ "$output" == *"cannot read"* ]]
  chmod 600 "$RELAY_DIR/.env"
  [ "$(cat "$RELAY_DIR/.env")" = "$(printf 'AUTH_TOKEN=keep\nCUSTOM=1')" ]
  [ -z "$(ls -A "$RELAY_DIR" | grep '^\.env\.')" ]
}

# grep filters the old file, sed reads it (and drops a byte order mark).
@test "env: a grep or sed error on the old .env fails the write and keeps the file" {
  local tool
  for tool in grep sed; do
    echo "row: $tool"
    printf 'AUTH_TOKEN=keep\nCUSTOM=1\n' > "$RELAY_DIR/.env"
    chmod 600 "$RELAY_DIR/.env"
    STUB_DIR="$(mktemp -d)"
    printf '#!/bin/sh\necho "%s: read error" >&2\nexit 2\n' "$tool" > "$STUB_DIR/$tool"
    chmod 755 "$STUB_DIR/$tool"
    run bash -c "
      INSTALL_SH_SOURCE_ONLY=1 . '${INSTALL_SH}'
      AUTH_TOKEN=new RELAY_PORT=8222
      PATH='${STUB_DIR}':\"\$PATH\" agent_relay_write_env '${RELAY_DIR}'
    "
    rm -rf "$STUB_DIR"
    [ "$status" -ne 0 ]
    [ "$(cat "$RELAY_DIR/.env")" = "$(printf 'AUTH_TOKEN=keep\nCUSTOM=1')" ]
    [ -z "$(ls -A "$RELAY_DIR" | grep '^\.env\.')" ]
  done
}

# ─── the whole installer: which token it uses ────────────────────────────────

# Run install.sh itself, non-root and port-only, against $RELAY_DIR: <preset> is
# the AUTH_TOKEN of the run, "-" leaves it unset; [port] sets RELAY_PORT, which
# is unset otherwise. Every docker call is logged to $WORK/docker-calls.
_install() {
  local preset="$1" bin="${WORK}/bin"
  local -a preset_env=(-u AUTH_TOKEN)
  [ "$preset" = "-" ] || preset_env=("AUTH_TOKEN=${preset}")
  [ "$#" -lt 2 ] || preset_env+=("RELAY_PORT=$2")
  mkdir -p "$bin" "${WORK}/home"
  printf '#!/bin/sh\n[ "$1" = "-u" ] && echo 1000 && exit 0\nexec /usr/bin/id "$@"\n' > "${bin}/id"
  printf '#!/bin/sh\necho "$*" >> "%s"\n[ "$1" = "--version" ] && echo "Docker version 24.0.0, build abc123"\nexit 0\n' \
    "${WORK}/docker-calls" > "${bin}/docker"
  printf '#!/bin/sh\necho 192.0.2.1\n' > "${bin}/hostname"
  # APPS_DIR=/apps needs no symlink; the shim drops the mkdir of /apps, the one
  # write that would leave the temp directories.
  printf '#!/usr/bin/env bash\na=(); for x in "$@"; do [ "$x" = /apps ] || a+=("$x"); done\nexec /bin/mkdir "${a[@]}"\n' \
    > "${bin}/mkdir"
  chmod +x "${bin}/id" "${bin}/docker" "${bin}/hostname" "${bin}/mkdir"
  : > "${WORK}/docker-calls"
  run env -u RELAY_DOMAIN -u RELAY_BIND -u RELAY_REWRITE -u RELAY_FORCE_RECREATE -u RELAY_PORT \
    -u TRAEFIK_EMAIL -u TRAEFIK_CA -u PEBBLE_URL -u TRAEFIK_IMAGE "${preset_env[@]}" \
    PATH="${bin}:${PATH}" HOME="${WORK}/home" RELAY_DIR="$RELAY_DIR" APPS_DIR=/apps RELAY_MODE=port-only \
    bash "$INSTALL_SH" 2>&1
}

# 32 characters, the minimum, holding every character of the allowed set that is
# not a letter or a digit.
PRESET='~Preset.token_value+with/marks=-'
BOM=$'\xef\xbb\xbf'

@test "installer: without a token in .env a preset AUTH_TOKEN is written and used; empty counts as unset" {
  [ "$(/usr/bin/id -u)" != "0" ] || skip "runs the whole installer; not as root"
  [ "${#PRESET}" -eq 32 ]
  # <old .env, "-" for none> <preset, "-" for unset> <token expected: preset or generated>
  local -a rows=(
    "-"                      "$PRESET" preset
    "FOO=bar"                "$PRESET" preset
    "AUTH_TOKEN="            "$PRESET" preset
    "${BOM}FOO=bar"          "$PRESET" preset
    "-"                      ""        generated
    "FOO=bar"                ""        generated
    "-"                      "-"       generated
  )
  local i old preset want line
  for ((i = 0; i < ${#rows[@]}; i += 3)); do
    old="${rows[i]}" preset="${rows[i + 1]}" want="${rows[i + 2]}"
    echo "row: old=$old preset=$preset want=$want"
    rm -f "$RELAY_DIR/.env"
    [ "$old" = "-" ] || printf '%s\n' "$old" > "$RELAY_DIR/.env"
    _install "$preset"
    [ "$status" -eq 0 ]
    [ "$(_count_key AUTH_TOKEN)" = "1" ]
    line="$(grep '^AUTH_TOKEN=' "$RELAY_DIR/.env")"
    if [ "$want" = preset ]; then
      [ "$line" = "AUTH_TOKEN=$PRESET" ]
    else
      [[ "$line" =~ ^AUTH_TOKEN=[0-9a-f]{64}$ ]]
    fi
  done
  # The written value is the value compose reads. This stays last: without
  # docker compose it reports the test as skipped, after the rows above ran.
  printf 'FOO=bar\n' > "$RELAY_DIR/.env"
  _install "$PRESET"
  [ "$status" -eq 0 ]
  _compose_sees_token "$PRESET"
}

@test "installer: RELAY_PORT follows the relay's PORT rule; a refused value changes nothing" {
  [ "$(/usr/bin/id -u)" != "0" ] || skip "runs the whole installer; not as root"
  local old; old="$(printf 'AUTH_TOKEN=%s\nPORT=9000' "$PRESET")"
  local port
  # 18446744073709551617 is 2^64 + 1: shell arithmetic that wraps reads it as 1.
  for port in 0 08222 65536 18446744073709551617 100000 abc +80 ' 80' '80 '; do
    echo "row: refused '$port'"
    printf '%s\n' "$old" > "$RELAY_DIR/.env"
    _install - "$port"
    [ "$status" -ne 0 ]
    printf '%s\n' "$output" | grep -F "RELAY_PORT='$port' is not" \
      | grep -qF 'plain decimal digits from 1 to 65535, with no sign, no leading zero'
    # The refusal comes without a shell arithmetic error before it.
    [ "$(printf '%s\n' "$output" | grep -c 'integer')" -eq 0 ]
    [ "$(cat "$RELAY_DIR/.env")" = "$old" ]
    [ "$(ls -A "$RELAY_DIR")" = ".env" ]
    # Nothing past the non-root detection: no Docker or compose step ran.
    [ -z "$(grep -vx 'info' "${WORK}/docker-calls")" ]
  done
  # <RELAY_PORT, "-" for unset> <PORT written>
  local -a rows=(1 1  65535 65535  - 8222  "" 8222)
  local i
  for ((i = 0; i < ${#rows[@]}; i += 2)); do
    port="${rows[i]}"
    echo "row: accepted '$port'"
    if [ "$port" = "-" ]; then _install -; else _install - "$port"; fi
    [ "$status" -eq 0 ]
    grep -Fqx "PORT=${rows[i + 1]}" "$RELAY_DIR/.env"
  done
}

@test "installer: the value of a token in .env is kept byte for byte with no preset or an equal one" {
  [ "$(/usr/bin/id -u)" != "0" ] || skip "runs the whole installer; not as root"
  local t; t="$(printf 'k%.0s' $(seq 1 32))"
  # <token line> <preset> <value the written AUTH_TOKEN= line holds>
  # The `:` rows are forms docker compose reads like `=`.
  local -a rows=(
    "AUTH_TOKEN=$t"                "-"  "$t"
    "AUTH_TOKEN=$t"                ""   "$t"
    "AUTH_TOKEN=$t"                "$t" "$t"
    "AUTH_TOKEN=\"$t\" # note"     "$t" "\"$t\" # note"
    "AUTH_TOKEN='$t'"              "$t" "'$t'"
    "AUTH_TOKEN=$t # note"         "$t" "$t # note"
    "export AUTH_TOKEN = $t"       "$t" "$t"
    "AUTH_TOKEN: $t"               "-"  "$t"
    "AUTH_TOKEN: $t"               "$t" "$t"
    "AUTH_TOKEN:$t"                "-"  "$t"
    "export AUTH_TOKEN :"$'\t'"$t"  "$t" "$t"
    "  AUTH_TOKEN : \"$t\" # note"  "$t" "\"$t\" # note"
    "AUTH_TOKEN: $t"$'\r'          "$t" "$t"
  )
  local i line preset value
  for ((i = 0; i < ${#rows[@]}; i += 3)); do
    line="${rows[i]}" preset="${rows[i + 1]}" value="${rows[i + 2]}"
    printf 'row: line=%q preset=%s\n' "$line" "$preset"
    printf '%s\n' "$line" > "$RELAY_DIR/.env"
    _install "$preset"
    [ "$status" -eq 0 ]
    [ "$(_count_key AUTH_TOKEN)" = "1" ]
    grep -Fqx -- "AUTH_TOKEN=$value" "$RELAY_DIR/.env"
  done
}

# docker compose skips a byte order mark at the start of .env and reads `KEY:
# value` like `KEY=value`, so such a token is the one in use. A custom line in
# either form, and the bytes of a mark inside a value, stay as they are.
@test "installer: a .env with a byte order mark or a colon keeps its token, one AUTH_TOKEN line and its other lines" {
  [ "$(/usr/bin/id -u)" != "0" ] || skip "runs the whole installer; not as root"
  local t; t="$(printf 'b%.0s' $(seq 1 32))"
  local custom=$'FOO: bar\nAUTH_TOKEN_OLD:x\nBAZ=a:b\nMY_PORT=5\n# PORT=1\n# AUTH_TOKEN=old'
  # <old file> <preset> <expected lines before APPS_DIR and PORT>
  local -a rows=(
    "${BOM}AUTH_TOKEN=$t"$'\n# note\nFOO=bar'    "-"  $'# note\nFOO=bar\n'"AUTH_TOKEN=$t"
    "${BOM}AUTH_TOKEN=$t"                        "$t" "AUTH_TOKEN=$t"
    "${BOM}"$'FOO=bar\n'"AUTH_TOKEN=$t"          "-"  $'FOO=bar\n'"AUTH_TOKEN=$t"
    "${BOM}"$'# note\n'"export AUTH_TOKEN=\"$t\"" "$t" $'# note\n'"AUTH_TOKEN=\"$t\""
    "${BOM}AUTH_TOKEN: $t"                       "-"  "AUTH_TOKEN=$t"
    "PORT: 9999"$'\nAPPS_DIR :/srv\n'"AUTH_TOKEN: $t"$'\n'"$custom" "-" "$custom"$'\n'"AUTH_TOKEN=$t"
    "FOO=a${BOM}b"$'\n'"AUTH_TOKEN=$t"           "-"  "FOO=a${BOM}b"$'\n'"AUTH_TOKEN=$t"
  )
  local i body preset kept
  for ((i = 0; i < ${#rows[@]}; i += 3)); do
    body="${rows[i]}" preset="${rows[i + 1]}" kept="${rows[i + 2]}"
    echo "row: body=$body preset=$preset"
    printf '%s\n' "$body" > "$RELAY_DIR/.env"
    _install "$preset"
    [ "$status" -eq 0 ]
    printf '%s\nAPPS_DIR=/apps\nPORT=8222\n' "$kept" > "${WORK}/expected"
    cmp "${WORK}/expected" "$RELAY_DIR/.env"
  done
}

# <preset> <old .env, "-" for none> <locale> <text the message must hold>: the run
# must stop, change no file and no container, and show neither token.
_assert_refused() {
  local preset="$1" old="$2" locale="$3" message="$4" before mode
  rm -f "$RELAY_DIR/.env"
  [ "$old" = "-" ] || printf '%s\n' "$old" > "$RELAY_DIR/.env"
  before="$(cd "$RELAY_DIR" && ls -lAn . && cat .env 2>/dev/null)" || true
  mode="$(_mode "$RELAY_DIR")"
  LC_ALL="$locale" _install "$preset"
  [ "$status" -ne 0 ]
  [[ "$output" == *"$message"* ]]
  [[ "$output" == *"Nothing was written or started."* ]]
  # The preset value and the value of the file never appear.
  [[ "$output" != *"$preset"* ]]
  [[ "$output" != *ssss* ]]
  [ "$(cd "$RELAY_DIR" && ls -lAn . && cat .env 2>/dev/null)" = "$before" ]
  [ "$(_mode "$RELAY_DIR")" = "$mode" ]
  # Only the non-root probe: nothing of Step 1 or later ran.
  [ "$(cat "${WORK}/docker-calls")" = "info" ]
}

@test "installer: a preset AUTH_TOKEN other than the token in .env stops before any change" {
  [ "$(/usr/bin/id -u)" != "0" ] || skip "runs the whole installer; not as root"
  local t; t="$(printf 's%.0s' $(seq 1 32))"
  local message="/.env holds another token"
  # Custom line after the managed keys: a rewrite of the file would move it.
  local -a rows=(
    "AUTH_TOKEN=$t"$'\nPORT=1\nFOO=bar'
    "AUTH_TOKEN=\"$t\" # note"
    "export AUTH_TOKEN = $t"
    "AUTH_TOKEN=$PRESET"$'\n'"AUTH_TOKEN=$t"
    "${BOM}AUTH_TOKEN=$t"
    "AUTH_TOKEN=${PRESET}x"
    "AUTH_TOKEN: $t"$'\nPORT=1\nFOO=bar'
    "AUTH_TOKEN:$t"
    "export AUTH_TOKEN : $t"
  )
  local old
  for old in "${rows[@]}"; do
    echo "row: $old"
    _assert_refused "$PRESET" "$old" C "$message"
    [[ "$output" == *"unset AUTH_TOKEN"* ]]
    [[ "$output" == *"To rotate it, set AUTH_TOKEN in ${RELAY_DIR}/.env"* ]]
    [[ "$output" == *"docker compose up -d --force-recreate"* ]]
  done
}

@test "installer: a preset AUTH_TOKEN that is too short or has another character stops before any change" {
  [ "$(/usr/bin/id -u)" != "0" ] || skip "runs the whole installer; not as root"
  local a31 a32 bad value
  a31="$(printf 'q%.0s' $(seq 1 31))"
  a32="${a31}q"
  _assert_refused "$a31" - C "is too short: 31 characters, but the relay needs at least 32"
  local outside="has a character outside A-Z a-z 0-9 . _ ~ + / = -"
  for bad in ' ' $'\t' $'\n' $'\r' '"' "'" '#' '$' '\' ':' '!' '@' ',' '*' '%' $'\xc3\xa4'; do
    value="${a32}${bad}"
    printf 'row: %q\n' "$value"
    _assert_refused "$value" - en_US.UTF-8 "$outside"
  done
  # Anywhere in the value, not only at its end: an unmatched line break would
  # write further lines into .env.
  local -a placed=(
    " $a32" "!$a32" $'\n'"$a32"
    "${a32:0:16} ${a32:16}" "${a32:0:16}!${a32:16}" "$a32"$'\n'"FOO=$a32"
  )
  for value in "${placed[@]}"; do
    printf 'row: %q\n' "$value"
    _assert_refused "$value" - C "$outside"
  done
  # A token that .env already holds is not exempt from the rules.
  _assert_refused "${a32}!" "AUTH_TOKEN=${a32}!" C "$outside"
}
