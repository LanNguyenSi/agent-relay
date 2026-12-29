#!/usr/bin/env bash
# agent-relay VPS bootstrap installer (adaptive modes)
# Usage (non-root, no env vars; /apps must already be a root-created symlink to APPS_DIR,
# see the APPS_DIR host/container contract in docs/operations.md):
#   curl -fsSL https://raw.githubusercontent.com/LanNguyenSi/agent-relay/main/install.sh | bash
#
# Usage (root with env vars: download first so the vars reach the elevated shell,
#   not curl; into a fresh mktemp -d directory, and run only once it downloaded):
#   d="$(mktemp -d)" &&
#   curl -fsSL https://raw.githubusercontent.com/LanNguyenSi/agent-relay/main/install.sh -o "$d/install.sh" &&
#   sudo RELAY_DOMAIN=relay.example.com TRAEFIK_EMAIL=you@example.com bash "$d/install.sh"
#   (NOTE: VAR=x curl ... | sudo bash is wrong — VAR binds to curl, not to the bash running the script,
#    and sudo resets the environment by default.)
#
# Modes (RELAY_MODE):
#   auto              Detect what's on :80 and pick greenfield / existing-traefik / port-only
#   greenfield        Create Traefik + traefik-public network, LE for RELAY_DOMAIN (default prior behaviour)
#   existing-traefik  Do NOT touch Traefik; join relay to an existing Traefik via TRAEFIK_NETWORK + TRAEFIK_CERTRESOLVER
#   port-only         No Traefik, no TLS; relay publishes to RELAY_BIND:RELAY_PORT directly.
#                     A re-run over a compose file that has a TLS router for the relay is
#                     refused (it would turn the HTTPS relay into plain HTTP) unless RELAY_REWRITE=1.
#
# Env-var surface:
#   AUTH_TOKEN             Optional bearer token for the API and MCP; empty counts as unset. When <RELAY_DIR>/.env holds
#                          no token, this value is written there and used (without it one is generated).
#                          At least 32 characters, all out of A-Z a-z 0-9 . _ ~ + / = -.
#                          When .env already holds a token, AUTH_TOKEN must equal the value docker compose reads
#                          from it, and that value stays as it is. A too short value, another character or another
#                          token stops the run before any file or container is changed; rotate the token in .env.
#                          Pass it in the environment (sudo resets the environment by default).
#   RELAY_DOMAIN           FQDN for TLS routing (required in existing-traefik; optional in greenfield:
#                          without it no TLS route is created and the relay is served only as plain
#                          HTTP on RELAY_PORT)
#   TRAEFIK_EMAIL          LE contact address (recommended in greenfield when RELAY_DOMAIN is set
#                            and TRAEFIK_CA is not self-signed; without it the installer warns and
#                            continues, and Traefik runs without an ACME resolver, so Let's Encrypt
#                            issues no certificate)
#   APPS_DIR               Host dir bind-mounted into the relay container as /apps (default /home/deploy/apps as root, $HOME/.local/share/agent-relay/apps non-root).
#                          Written verbatim into the compose volume line, so it must begin with / or .
#                          and hold no colon, no control character other than tab and DEL, no white
#                          space before # and no $ before a letter, _, { or $.
#   RELAY_DIR              Where install.sh writes compose + .env (default /opt/agent-relay as root, $HOME/.local/share/agent-relay non-root)
#   RELAY_PORT             Container port (default 8222; empty counts as unset). Plain decimal digits from 1
#                          to 65535, with no sign, no leading zero and no surrounding spaces, the form the relay
#                          starts on. Any other value stops the run before anything is changed.
#   RELAY_MODE             auto | greenfield | existing-traefik | port-only  (default auto)
#   TRAEFIK_NETWORK        Docker network to attach to in existing-traefik mode (default traefik-public)
#   TRAEFIK_CERTRESOLVER   ACME resolver name on the existing Traefik (default letsencrypt)
#   TRAEFIK_IMAGE          Image for the greenfield Traefik (default traefik:v3.7.18). Written
#                          verbatim as the compose image: line, so it must be non-empty and
#                          contain no whitespace or newline. A greenfield re-run with a new
#                          value converges the running Traefik; the installer never upgrades
#                          the image on its own.
#   TRAEFIK_CA             TLS provider for greenfield Traefik (default letsencrypt):
#                            letsencrypt  Let's Encrypt production CA (default)
#                            staging      Let's Encrypt staging CA (for testing; untrusted cert)
#                            pebble       Custom Pebble CA server at PEBBLE_URL (for local testing)
#                            self-signed  Traefik built-in self-signed cert; no ACME at all
#   PEBBLE_URL             Pebble CA server URL; required when TRAEFIK_CA=pebble
#   RELAY_BIND             Host bind IP for the published plain-HTTP port (default 127.0.0.1;
#                          use 0.0.0.0 to expose). port-only: always applies. greenfield: applies
#                          when set explicitly; unset, the port binds 127.0.0.1 if a TLS route
#                          exists (RELAY_DOMAIN plus TRAEFIK_EMAIL or TRAEFIK_CA=self-signed) and
#                          all interfaces otherwise (no other way in). An empty value counts as unset.
#                          The Step 7 firewall hint treats 127.0.0.1 and ::1 as loopback: a relay bound
#                          to either gets no firewall port and no RELAY_BIND advice.
#   SKIP_TRAEFIK=1         Back-compat alias for RELAY_MODE=port-only
#   TRAEFIK_REWRITE=1      Greenfield re-run: let the installer rewrite an existing /opt/traefik/docker-compose.yml
#                          that has an ACME resolver even though this run would write none (TRAEFIK_EMAIL empty
#                          or TRAEFIK_CA=self-signed). Without it that re-run stops before changing the Traefik compose file.
#   RELAY_REWRITE=1        Greenfield or port-only re-run: let the installer rewrite an existing
#                          <RELAY_DIR>/docker-compose.yml that has a TLS route for the relay
#                          (traefik.http.routers.relay.tls...) although this
#                          run would write none, or that binds the plain-HTTP port to a specific address (not
#                          0.0.0.0 or ::) although this run would bind another one. Without it that re-run stops
#                          before anything is changed. The bind check is greenfield-only: port-only always
#                          publishes on this run's RELAY_BIND and does not compare it with the existing bind,
#                          so repeat the first install's RELAY_BIND on a port-only re-run.
#   RELAY_FORCE_RECREATE=1 Remove an existing agent-relay container before `docker compose up` (use after a failed or conflicting earlier install)

set -euo pipefail

RELAY_DIR="${RELAY_DIR:-}"  # actual default set after root detection below
APPS_DIR="${APPS_DIR:-}"    # actual default set after root detection below
RELAY_PORT="${RELAY_PORT:-8222}"
# What the operator set as AUTH_TOKEN, saved before the run assigns AUTH_TOKEN
# its own value further down. Empty counts as unset.
AGENT_RELAY_PRESET_TOKEN="${AUTH_TOKEN:-}"
TRAEFIK_EMAIL="${TRAEFIK_EMAIL:-}"
RELAY_DOMAIN="${RELAY_DOMAIN:-}"
RELAY_MODE="${RELAY_MODE:-auto}"
# Track whether user explicitly set TRAEFIK_NETWORK so existing-traefik mode
# can auto-adopt the detected network without overriding an explicit choice.
if [ -n "${TRAEFIK_NETWORK:-}" ]; then
  TRAEFIK_NETWORK_EXPLICIT=1
else
  TRAEFIK_NETWORK_EXPLICIT=0
fi
TRAEFIK_NETWORK="${TRAEFIK_NETWORK:-traefik-public}"
TRAEFIK_CERTRESOLVER="${TRAEFIK_CERTRESOLVER:-letsencrypt}"
# Pinned default: the greenfield compose must never float on a major tag.
# ${VAR-default} (no colon) instead of ${VAR:-default} so an explicitly empty
# TRAEFIK_IMAGE stays empty and agent_relay_validate_traefik_image rejects it
# instead of silently falling back to the default.
TRAEFIK_IMAGE="${TRAEFIK_IMAGE-traefik:v3.7.18}"
TRAEFIK_CA="${TRAEFIK_CA:-letsencrypt}"
PEBBLE_URL="${PEBBLE_URL:-}"
# RELAY_BIND_SET=1 only for an explicitly set, non-empty RELAY_BIND (empty counts as
# unset); greenfield uses it to pick the plain-HTTP port binding.
RELAY_BIND_SET="${RELAY_BIND:+1}"
RELAY_BIND="${RELAY_BIND:-127.0.0.1}"

# Back-compat: SKIP_TRAEFIK=1 → port-only (only when mode wasn't explicitly set)
if [ "${SKIP_TRAEFIK:-}" = "1" ] && [ "$RELAY_MODE" = "auto" ]; then
  RELAY_MODE="port-only"
fi

# ── Colors ──────────────────────────────────────────────────────────────────
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
CYAN='\033[0;36m'
NC='\033[0m'

log()  { echo -e "${GREEN}[✓]${NC} $1"; }
warn() { echo -e "${YELLOW}[!]${NC} $1" >&2; }
err()  { echo -e "${RED}[✗]${NC} $1" >&2; exit 1; }
info() { echo -e "${CYAN}[i]${NC} $1"; }

# ── Directory resolution ─────────────────────────────────────────────────────
# Extracted as a named function so tests can source this file with
# INSTALL_SH_SOURCE_ONLY=1 and exercise the real logic via controlled shims.
agent_relay_detect_dirs() {
  NONROOT=0
  if [ "$(id -u)" -ne 0 ]; then
    if docker info &>/dev/null; then
      NONROOT=1
      RELAY_DIR="${RELAY_DIR:-${HOME}/.local/share/agent-relay}"
      APPS_DIR="${APPS_DIR:-${HOME}/.local/share/agent-relay/apps}"
      info "Non-root mode: Docker accessible without sudo. Install writes to ${RELAY_DIR}"
    else
      err "Run as root: sudo bash install.sh (or add yourself to the docker group for non-root install)"
    fi
  fi
  # Apply root-mode defaults (no-op when already set above or by env).
  : "${RELAY_DIR:=/opt/agent-relay}"
  : "${APPS_DIR:=/home/deploy/apps}"
}

# ── Greenfield compatibility check ───────────────────────────────────────────
# Isolated as a named function so tests can assert on it directly.
# Guards both the mode AND non-root so it is safe to call unconditionally.
agent_relay_check_greenfield_compat() {
  [ "$RELAY_MODE" = "greenfield" ] || return 0
  [ "$NONROOT" != "1" ] && return 0
  err "RELAY_MODE=greenfield requires root (Traefik bootstrap writes to /opt/traefik and binds :80/:443). Re-run with sudo, or use RELAY_MODE=existing-traefik or RELAY_MODE=port-only."
}

# ── Input validation ─────────────────────────────────────────────────────────
# Defined before the INSTALL_SH_SOURCE_ONLY guard so tests can source this
# file and call validate_value directly without running the full installer.
#
# Validates values that get interpolated into compose files / Traefik labels /
# heredocs. A newline in RELAY_DOMAIN breaks compose YAML; a shell metachar in
# TRAEFIK_NETWORK breaks labels. Reject early with a clear error rather than
# failing deep inside docker compose.
validate_value() {
  local name="$1" value="$2" pattern="$3"
  [ -z "$value" ] && return 0
  [[ "$value" =~ ^${pattern}$ ]] || err "${name}='${value}' has invalid characters (expected: ${pattern})."
}

# RELAY_PORT becomes PORT in .env, so it follows the relay's own rule for PORT
# (src/config/env.ts): anything else would install a relay that does not start.
# The pattern bounds the length before the numeric compare, which keeps a long
# digit string out of shell arithmetic. LC_ALL=C makes [0-9] the ASCII digits.
agent_relay_validate_relay_port() {
  local LC_ALL=C
  if ! [[ "$RELAY_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || ! [ "$RELAY_PORT" -le 65535 ]; then
    err "RELAY_PORT='${RELAY_PORT}' is not a port the relay starts on (expected plain decimal digits from 1 to 65535, with no sign, no leading zero and no surrounding spaces)."
  fi
}

# TRAEFIK_IMAGE is written verbatim as the generated compose image: line, so a
# space or newline there breaks the YAML and an empty value drops the image.
# That makes empty an error rather than "use the default", which is exactly
# what validate_value's empty-skip means, so this var gets its own check;
# unset still gets the default from the assignment above.
agent_relay_validate_traefik_image() {
  case "${TRAEFIK_IMAGE:-}" in
    "")            err "TRAEFIK_IMAGE must not be empty (use an image reference like traefik:v3.7.18)." ;;
    *[[:space:]]*) err "TRAEFIK_IMAGE='${TRAEFIK_IMAGE}' must not contain whitespace or newlines (it is written verbatim into the Traefik compose file)." ;;
  esac
  # Image reference characters only, starting with a letter or digit: anything
  # else (YAML indicators such as * & ! { % @ or a compose ${...}) would break
  # or silently change the generated compose file.
  [[ "$TRAEFIK_IMAGE" =~ ^[A-Za-z0-9][A-Za-z0-9._:/@-]*$ ]] \
    || err "TRAEFIK_IMAGE='${TRAEFIK_IMAGE}' is not an image reference (allowed: letters, digits and . _ : / @ -, starting with a letter or digit)."
}

# APPS_DIR is written verbatim, unquoted, into the compose volume line
# `- ${APPS_DIR}:/apps`, so some values make Compose mount another directory
# than the one the installer creates, or make the file unreadable. This names
# what is refused and accepts every other path (spaces, quotes, brackets and
# non-ASCII letters work), which is why it is not a validate_value allow list.
# LC_ALL=C makes the patterns match bytes, whatever the caller's locale is.
# U+0085, U+2028 and U+2029 also end a line for Docker Compose. Each is matched
# as its whole UTF-8 byte sequence: in a bracket expression the single bytes
# would refuse ordinary letters. Bytes that are not valid UTF-8 are refused
# first, by walking the bytes under LC_ALL=C: the second byte of a sequence
# has a range of its own, so a cut-off sequence, an overlong form or an
# encoded surrogate is refused, not only a stray continuation byte. bash 3.2
# prints a byte above 0x7F as a negative number, hence the mask.
agent_relay_validate_apps_dir() {
  local LC_ALL=C
  local shown="'${APPS_DIR}'" reason
  local rest="$APPS_DIR" code n low high i b utf8_ok=1
  while [ -n "$rest" ] && [ "$utf8_ok" -eq 1 ]; do
    code=$(($(printf '%d' "'${rest:0:1}") & 255))
    if [ "$code" -lt 128 ]; then
      rest="${rest:1}"
      continue
    fi
    if [ "$code" -ge 194 ] && [ "$code" -le 223 ]; then n=1; low=128; high=191
    elif [ "$code" -eq 224 ]; then n=2; low=160; high=191
    elif [ "$code" -ge 225 ] && [ "$code" -le 236 ]; then n=2; low=128; high=191
    elif [ "$code" -eq 237 ]; then n=2; low=128; high=159
    elif [ "$code" -ge 238 ] && [ "$code" -le 239 ]; then n=2; low=128; high=191
    elif [ "$code" -eq 240 ]; then n=3; low=144; high=191
    elif [ "$code" -ge 241 ] && [ "$code" -le 243 ]; then n=3; low=128; high=191
    elif [ "$code" -eq 244 ]; then n=3; low=128; high=143
    else utf8_ok=0; break; fi
    rest="${rest:1}"
    i=0
    while [ "$i" -lt "$n" ] && [ "$utf8_ok" -eq 1 ]; do
      if [ -z "$rest" ]; then utf8_ok=0; break; fi
      b=$(($(printf '%d' "'${rest:0:1}") & 255))
      if [ "$i" -eq 0 ]; then
        if [ "$b" -lt "$low" ] || [ "$b" -gt "$high" ]; then utf8_ok=0; break; fi
      elif [ "$b" -lt 128 ] || [ "$b" -gt 191 ]; then utf8_ok=0; break; fi
      rest="${rest:1}"
      i=$((i + 1))
    done
  done
  if [ "$utf8_ok" -ne 1 ]; then
    shown="$(printf '%q' "$APPS_DIR")"
    err "APPS_DIR=${shown//\\/\\\\} is not valid UTF-8, which Docker Compose cannot read back from the generated file. Nothing was changed."
  fi
  case "$APPS_DIR" in
    *[$'\001'-$'\010'$'\012'-$'\037']* | *$'\302\205'* | *$'\342\200\250'* | *$'\342\200\251'*)
      # Shell-quoted, so the message shows the character instead of sending it to the terminal.
      shown="$(printf '%q' "$APPS_DIR")"
      reason="contains a line break or another control character, which breaks the compose file" ;;
    *:*)
      reason="contains a colon, which Docker Compose reads as the separator between host and container path" ;;
    *[[:blank:]]'#'*)
      reason="has white space before '#', which the compose file reads as the start of a comment" ;;
    *\$[A-Za-z_'{$']*)
      reason="has '\$' before a letter, '_', '{' or '\$', which Docker Compose reads as a variable" ;;
    [/.]*) return 0 ;;
    *)
      reason="does not begin with '/' or '.', so Docker Compose would not mount the directory of that name" ;;
  esac
  # err prints with echo -e: doubled backslashes show the value as it is.
  err "APPS_DIR=${shown//\\/\\\\} ${reason}. Nothing was changed."
}

# ── Greenfield compose writers ───────────────────────────────────────────────
# Extracted as named functions so tests can source this file with
# INSTALL_SH_SOURCE_ONLY=1 and exercise compose generation with controlled env.

# Write Traefik docker-compose.yml to <traefik_dir>/docker-compose.yml.
# Uses globals: TRAEFIK_EMAIL, TRAEFIK_CA, PEBBLE_URL, TRAEFIK_IMAGE.
agent_relay_write_traefik_compose() {
  local traefik_dir="$1"
  cat > "${traefik_dir}/docker-compose.yml" <<TRAEFIK_EOF
services:
  traefik:
    image: ${TRAEFIK_IMAGE}
    container_name: traefik
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
    healthcheck:
      # The ping entrypoint (:8082) is internal only: it has no ports: mapping.
      # The traefik healthcheck command is a separate process with its own static
      # config, so it repeats the two flags that locate the ping endpoint.
      test: ["CMD", "traefik", "healthcheck", "--ping", "--ping.entrypoint=ping", "--entrypoints.ping.address=:8082"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 20s
    command:
      - "--providers.docker=true"
      - "--providers.docker.exposedbydefault=false"
      - "--providers.docker.network=traefik-public"
      - "--entrypoints.web.address=:80"
      - "--entrypoints.web.asdefault=true"
      - "--entrypoints.websecure.address=:443"
      - "--entrypoints.websecure.asdefault=true"
      - "--ping=true"
      - "--ping.entrypoint=ping"
      - "--entrypoints.ping.address=:8082"
$(if [ -n "$TRAEFIK_EMAIL" ] && [ "$TRAEFIK_CA" != "self-signed" ]; then
cat <<ACME
      - "--entrypoints.web.http.redirections.entrypoint.to=websecure"
      - "--entrypoints.web.http.redirections.entrypoint.scheme=https"
      - "--certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=web"
      - "--certificatesresolvers.letsencrypt.acme.email=${TRAEFIK_EMAIL}"
      - "--certificatesresolvers.letsencrypt.acme.storage=/acme.json"
ACME
case "$TRAEFIK_CA" in
  staging) echo '      - "--certificatesresolvers.letsencrypt.acme.caserver=https://acme-staging-v02.api.letsencrypt.org/directory"' ;;
  pebble)  echo "      - \"--certificatesresolvers.letsencrypt.acme.caserver=${PEBBLE_URL}\"" ;;
esac
fi)
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
$([ "$TRAEFIK_CA" != "self-signed" ] && echo "      - ${traefik_dir}/acme.json:/acme.json")
    networks:
      - traefik-public

networks:
  traefik-public:
    external: true
TRAEFIK_EOF
}

# True (exit 0) when the greenfield config produces a TLS route: RELAY_DOMAIN is
# set AND (TRAEFIK_EMAIL is set OR TRAEFIK_CA is self-signed). This is the single
# source of truth for that condition; both agent_relay_write_relay_compose (which
# decides whether to emit the Traefik labels) and the Step 7 summary (which
# decides the HTTPS URL and GREENFIELD_TLS_ROUTE) call it so they can never drift.
# Uses globals: RELAY_DOMAIN, TRAEFIK_EMAIL, TRAEFIK_CA.
agent_relay_greenfield_tls_route() {
  [ -n "$RELAY_DOMAIN" ] && { [ -n "$TRAEFIK_EMAIL" ] || [ "$TRAEFIK_CA" = "self-signed" ]; }
}

# The effective host bind of the published plain-HTTP port, i.e. the bind the
# relay compose port line actually uses. Single source of truth shared by
# agent_relay_write_relay_compose (greenfield port line) and the Step 7 UFW
# hint (via agent_relay_ufw_ports), so the hint can never name a port the
# relay is not reachable on. Rules, highest winner first:
#   - non-greenfield modes: RELAY_BIND. port-only publishes exactly
#     ${RELAY_BIND}:${RELAY_PORT}:${RELAY_PORT} whatever RELAY_BIND_SET says,
#     and existing-traefik publishes no host port at all, so the
#     all-interfaces fallback never applies outside greenfield.
#   - greenfield with a TLS route: RELAY_BIND (default 127.0.0.1; the plain
#     port is not the way in, so loopback is a safe default; an explicit
#     RELAY_BIND still wins because it IS RELAY_BIND here).
#   - greenfield without a TLS route and without an explicit RELAY_BIND
#     (RELAY_BIND_SET != 1, unset or empty): the line is the bare
#     PORT:PORT form, i.e. all interfaces, represented as 0.0.0.0.
#   - otherwise: RELAY_BIND (an explicit bind, even 0.0.0.0).
# Uses globals: RELAY_MODE, RELAY_BIND, RELAY_BIND_SET and the globals of
# agent_relay_greenfield_tls_route. Prints the value; always exits 0.
agent_relay_relay_bind() {
  if [ "$RELAY_MODE" != "greenfield" ] || agent_relay_greenfield_tls_route || [ "${RELAY_BIND_SET:-}" = "1" ]; then
    printf '%s' "$RELAY_BIND"
  else
    printf '0.0.0.0'
  fi
}

# Refuse a re-run that would silently downgrade an existing relay compose file
# written by an earlier run: in greenfield and in port-only the file
# <relay_dir>/docker-compose.yml is rewritten unconditionally, and the file is
# generated from the variables of the run, so a bare re-run (no RELAY_DOMAIN,
# TRAEFIK_EMAIL, TRAEFIK_CA, RELAY_BIND) drops the TLS labels and, in greenfield,
# can change the bind of the plain-HTTP port, for example from 127.0.0.1 to all
# interfaces. Two losses are detected, both by line-level matching of the
# `- key=value` label and `- "addr:port:port"` port forms the installer writes
# (comment lines are ignored; a hand-edited file in another YAML form, such as a
# label map or an environment-variable port, is not recognised):
#   (a) the file has a TLS router for the relay (traefik.http.routers.relay.tls=true
#       or traefik.http.routers.relay.tls.certresolver=) and this run writes no
#       TLS route. In greenfield that is agent_relay_greenfield_tls_route failing;
#       in port-only it is always true, because that writer emits no router
#       labels whatever RELAY_DOMAIN says (Step 4 only warns about the ignored
#       domain), so a port-only re-run over a TLS compose would turn an HTTPS
#       relay into a plain HTTP one.
#   (b) greenfield only: the file has a bind-qualified port line (quoted,
#       single-quoted or unquoted; IPv4, plain or bracketed IPv6) whose address
#       is neither 0.0.0.0 nor :: and the effective bind of this run
#       (agent_relay_relay_bind) differs from that address. A bare PORT:PORT
#       line and a 0.0.0.0 or :: line already publish on all interfaces, so
#       nothing narrower can be lost there. The check is greenfield-only because
#       port-only publishes exactly ${RELAY_BIND}:${RELAY_PORT}:${RELAY_PORT}
#       and is deliberately not compared with the existing bind: a port-only
#       re-run replaces the bind with this run's RELAY_BIND (documented).
# RELAY_REWRITE=1 lets the rewrite proceed (with a warning naming the loss). No
# refusal for another mode (existing-traefik keeps the relay's TLS labels and
# publishes no host port), no file, a file that is not readable or a file
# without either marker. Writes nothing; err exits before any file or network
# is changed. Uses globals: RELAY_MODE, RELAY_DOMAIN, TRAEFIK_EMAIL, TRAEFIK_CA,
# RELAY_BIND, RELAY_BIND_SET, RELAY_REWRITE.
agent_relay_relay_compose_guard() {
  local relay_dir="$1"
  local compose_file="${relay_dir}/docker-compose.yml"
  local content bind line addr addr_lc bind_lc lost="" advice="" run_desc="" rerun_advice=""
  local port_re='^[[:space:]]*-[[:space:]]*["'"'"']?([][0-9a-fA-F:.]+):[0-9]+:[0-9]+'

  case "$RELAY_MODE" in
    greenfield|port-only) ;;
    *) return 0 ;;
  esac
  [ -f "$compose_file" ] && [ -r "$compose_file" ] || return 0
  # Comment lines out first so a commented-out label or port never counts.
  # grep exits 1 for an empty or comment-only file; that is not an error here.
  content="$(grep -v '^[[:space:]]*#' "$compose_file" || true)"

  if { [ "$RELAY_MODE" = "port-only" ] || ! agent_relay_greenfield_tls_route; } \
    && grep -Eq 'traefik\.http\.routers\.relay\.tls(=true|\.certresolver=)' <<<"$content"; then
    lost="the TLS route for the relay (HTTPS on its domain)"
    advice="the RELAY_DOMAIN and TRAEFIK_EMAIL (or TRAEFIK_CA=self-signed) values of the first install"
  fi
  bind="$(agent_relay_relay_bind)"
  bind_lc="$(printf '%s' "$bind" | tr 'A-F' 'a-f')"
  addr=""
  if [ "$RELAY_MODE" = "greenfield" ]; then
    while IFS= read -r line; do
      if [[ "$line" =~ $port_re ]]; then
        addr="${BASH_REMATCH[1]}"
        addr="${addr#[}"
        addr="${addr%]}"
        addr_lc="$(printf '%s' "$addr" | tr 'A-F' 'a-f')"
        if [ "$addr" != "0.0.0.0" ] && [ "$addr" != "::" ] && [ "$addr_lc" != "$bind_lc" ]; then
          break
        fi
      fi
      addr=""
    done <<<"$content"
  fi
  if [ -n "$addr" ]; then
    lost="${lost:+${lost} and }the existing bind ${addr} of the plain-HTTP port (this run would publish it on ${bind})"
    advice="${advice:+${advice} and }RELAY_BIND=${addr}"
  fi
  [ -n "$lost" ] || return 0

  if [ "${RELAY_REWRITE:-}" = "1" ]; then
    warn "RELAY_REWRITE=1: rewriting ${compose_file} although this run drops ${lost}."
    return 0
  fi
  if [ "$RELAY_MODE" = "greenfield" ]; then
    run_desc="this run (RELAY_DOMAIN='${RELAY_DOMAIN}', TRAEFIK_EMAIL='${TRAEFIK_EMAIL}', TRAEFIK_CA='${TRAEFIK_CA}', effective bind ${bind})"
    rerun_advice="Re-run with ${advice}, or with the RELAY_MODE of the first install if it was not greenfield, or set RELAY_REWRITE=1 to rewrite it anyway."
  else
    run_desc="this run (RELAY_MODE=port-only, effective bind ${bind})"
    rerun_advice="Re-run with ${advice} and the RELAY_MODE of the first install, or set RELAY_REWRITE=1 to rewrite it anyway."
  fi
  err "${compose_file} exists and ${run_desc} would drop ${lost}. ${rerun_advice} Nothing was changed."
}

# Bring the greenfield Traefik to the state the installer describes.
# Uses the globals of agent_relay_write_traefik_compose plus TRAEFIK_CA.
#   - no container named "traefik" runs: write the compose file and start it.
#   - one runs and <traefik_dir>/docker-compose.yml exists (the installer's own
#     file): rewrite the file and run "up -d", which recreates the container
#     only when its configuration changed.
#   - one runs and the file does not exist: it is not the installer's Traefik;
#     leave it alone and warn.
# Before an existing file is rewritten it is copied to docker-compose.yml.bak.
# An existing file with an ACME resolver is not rewritten into one without
# (TRAEFIK_EMAIL empty or TRAEFIK_CA=self-signed) unless TRAEFIK_REWRITE=1: that
# would drop the TLS resolver for every route on this Traefik.
agent_relay_bootstrap_traefik() {
  local traefik_dir="$1"
  local compose_file="${traefik_dir}/docker-compose.yml"
  local running

  if ! docker network inspect traefik-public &>/dev/null; then
    docker network create traefik-public >/dev/null
    log "Created traefik-public network"
  else
    log "traefik-public network exists"
  fi

  running="$(docker ps --format '{{.Names}}' || true)"
  if printf '%s\n' "$running" | grep -qx 'traefik'; then
    if [ ! -f "$compose_file" ]; then
      warn "A Traefik container is running but ${compose_file} does not exist: this Traefik is not managed by the installer and will not be updated (log rotation, healthcheck)."
      return 0
    fi
    log "Traefik already running, converging compose"
  else
    info "Starting Traefik..."
    mkdir -p "$traefik_dir"
  fi

  if [ -f "$compose_file" ]; then
    if grep -q -e '--certificatesresolvers\.' "$compose_file" \
      && { [ -z "$TRAEFIK_EMAIL" ] || [ "$TRAEFIK_CA" = "self-signed" ]; } \
      && [ "${TRAEFIK_REWRITE:-}" != "1" ]; then
      err "${compose_file} has an ACME certificate resolver, but this run (TRAEFIK_EMAIL='${TRAEFIK_EMAIL}', TRAEFIK_CA='${TRAEFIK_CA}') would write none: Traefik would lose TLS for every route. Re-run with the TRAEFIK_EMAIL and TRAEFIK_CA values of the first install, or set TRAEFIK_REWRITE=1 to rewrite it anyway. The Traefik compose file was not changed."
    fi
    cp -p "$compose_file" "${compose_file}.bak"
    log "Previous ${compose_file} kept as ${compose_file}.bak"
  fi

  # The compose file bind-mounts acme.json; a missing source would be created
  # by docker as a directory. Traefik skips the resolver when the file is
  # readable by others, so an existing regular file is tightened on every run.
  if [ "$TRAEFIK_CA" != "self-signed" ]; then
    [ -e "${traefik_dir}/acme.json" ] || touch "${traefik_dir}/acme.json"
    if [ -f "${traefik_dir}/acme.json" ]; then
      chmod 600 "${traefik_dir}/acme.json"
    fi
  fi

  agent_relay_write_traefik_compose "$traefik_dir"
  docker compose -f "$compose_file" up -d
  log "Traefik is up to date"
}

# Write relay docker-compose.yml to <relay_dir>/docker-compose.yml.
# Uses globals: RELAY_MODE, RELAY_PORT, APPS_DIR, RELAY_DOMAIN, TRAEFIK_EMAIL,
#               TRAEFIK_CA, TRAEFIK_NETWORK, TRAEFIK_CERTRESOLVER, RELAY_BIND,
#               RELAY_BIND_SET.
agent_relay_write_relay_compose() {
  local relay_dir="$1"
  local relay_network_name relay_cert_resolver relay_labels relay_port_line relay_bind
  case "$RELAY_MODE" in
    greenfield)
      relay_network_name="traefik-public"
      relay_bind="$(agent_relay_relay_bind)"
      if [ "$TRAEFIK_CA" = "self-signed" ]; then
        relay_cert_resolver=""
      else
        relay_cert_resolver="letsencrypt"
      fi
      # Labels are needed when RELAY_DOMAIN is set AND (TRAEFIK_EMAIL is set OR using self-signed).
      if agent_relay_greenfield_tls_route; then
        if [ -n "$relay_cert_resolver" ]; then
          relay_labels="    labels:
      - traefik.enable=true
      - traefik.docker.network=${relay_network_name}
      - traefik.http.routers.relay.rule=Host(\`${RELAY_DOMAIN}\`)
      - traefik.http.routers.relay.entrypoints=websecure
      - traefik.http.routers.relay.tls.certresolver=${relay_cert_resolver}
      - traefik.http.services.relay.loadbalancer.server.port=${RELAY_PORT}"
        else
          # self-signed: no certresolver, but tls=true makes the router TLS-terminated
          # so Traefik serves its built-in default self-signed cert (without it the
          # websecure router is plaintext on :443 and the TLS handshake fails).
          relay_labels="    labels:
      - traefik.enable=true
      - traefik.docker.network=${relay_network_name}
      - traefik.http.routers.relay.rule=Host(\`${RELAY_DOMAIN}\`)
      - traefik.http.routers.relay.entrypoints=websecure
      - traefik.http.routers.relay.tls=true
      - traefik.http.services.relay.loadbalancer.server.port=${RELAY_PORT}"
        fi
        # TLS route exists: the plain-HTTP port is not the way in, so it defaults
        # to loopback. An explicit RELAY_BIND wins (agent_relay_relay_bind
        # returns RELAY_BIND whenever a TLS route exists).
        relay_port_line="${relay_bind}:${RELAY_PORT}:${RELAY_PORT}"
      else
        relay_labels=""
        # No TLS route: the published port is the only access path. All
        # interfaces unless RELAY_BIND was set explicitly: agent_relay_relay_bind
        # falls back to 0.0.0.0 only when RELAY_BIND was not set, and the bare
        # PORT:PORT line (all interfaces) is emitted only for that fallback; an
        # explicit RELAY_BIND, even 0.0.0.0, keeps the bind-qualified line.
        # The first term is redundant with the second (the function returns
        # 0.0.0.0 both for the fallback and for an explicit 0.0.0.0), so the
        # qualified-vs-bare choice rests on RELAY_BIND_SET alone.
        if [ "$relay_bind" != "0.0.0.0" ] || [ "${RELAY_BIND_SET:-}" = "1" ]; then
          relay_port_line="${relay_bind}:${RELAY_PORT}:${RELAY_PORT}"
        else
          relay_port_line="${RELAY_PORT}:${RELAY_PORT}"
        fi
      fi
      cat > "${relay_dir}/docker-compose.yml" <<COMPOSE_EOF
services:
  relay:
    image: ghcr.io/lannguyensi/agent-relay:latest
    container_name: agent-relay
    init: true
    restart: unless-stopped
    env_file: .env
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
    ports:
      - "${relay_port_line}"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ${APPS_DIR}:/apps
${relay_labels}
    networks:
      - ${relay_network_name}
      - default

networks:
  ${relay_network_name}:
    external: true
COMPOSE_EOF
      ;;

    existing-traefik)
      relay_labels="    labels:
      - traefik.enable=true
      - traefik.docker.network=${TRAEFIK_NETWORK}
      - traefik.http.routers.relay.rule=Host(\`${RELAY_DOMAIN}\`)
      - traefik.http.routers.relay.entrypoints=websecure
      - traefik.http.routers.relay.tls.certresolver=${TRAEFIK_CERTRESOLVER}
      - traefik.http.services.relay.loadbalancer.server.port=${RELAY_PORT}"
      cat > "${relay_dir}/docker-compose.yml" <<COMPOSE_EOF
services:
  relay:
    image: ghcr.io/lannguyensi/agent-relay:latest
    container_name: agent-relay
    init: true
    restart: unless-stopped
    env_file: .env
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
    expose:
      - "${RELAY_PORT}"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ${APPS_DIR}:/apps
${relay_labels}
    networks:
      - ${TRAEFIK_NETWORK}
      - default

networks:
  ${TRAEFIK_NETWORK}:
    external: true
COMPOSE_EOF
      ;;

    port-only)
      cat > "${relay_dir}/docker-compose.yml" <<COMPOSE_EOF
services:
  relay:
    image: ghcr.io/lannguyensi/agent-relay:latest
    container_name: agent-relay
    init: true
    restart: unless-stopped
    env_file: .env
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
    ports:
      - "${RELAY_BIND}:${RELAY_PORT}:${RELAY_PORT}"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ${APPS_DIR}:/apps
    networks:
      - default
COMPOSE_EOF
      ;;
  esac
}

# Key line of a managed key as docker compose env_file reads it: optional
# leading white space, optional `export`, the key, optional white space, then
# `=` or `:`. White space here is what [[:space:]] matches; compose also skips
# some non-ASCII spaces, which the installer does not look for.
AGENT_RELAY_MANAGED_KEY_RE='^[[:space:]]*(export[[:space:]]+)?(AUTH_TOKEN|APPS_DIR|PORT)[[:space:]]*[=:]'

# Print <file> without a UTF-8 byte order mark at its start. docker compose
# skips that mark, so the first line of such a .env counts for it.
agent_relay_env_content() {
  LC_ALL=C sed $'1s/^\xef\xbb\xbf//' "$1"
}

# Print the RAW AUTH_TOKEN value of <relay_dir>/.env: the LAST AUTH_TOKEN line
# (compose env_file parsing is last-wins) with `export `, the `=` or `:` and the
# white space around it, and trailing white space removed; empty when the file
# or the line is absent. Quotes and an inline comment the operator wrote are
# kept, so agent_relay_write_env writes that value back byte for byte after
# `AUTH_TOKEN=` and a re-run never changes what compose reads.
# For showing the token use agent_relay_display_token. An unreadable .env must
# stop the run: falling through would replace the token that every connected
# client uses.
agent_relay_read_env_token() {
  local relay_dir="$1" token=""
  if [ -f "$relay_dir/.env" ]; then
    [ -r "$relay_dir/.env" ] || err "cannot read $relay_dir/.env; fix its owner or mode and re-run"
    # C locale and -a: a byte that is not valid text in the run's locale stays
    # in the value instead of turning the line into no line at all.
    token="$(agent_relay_env_content "$relay_dir/.env" \
      | LC_ALL=C grep -a -E '^[[:space:]]*(export[[:space:]]+)?AUTH_TOKEN[[:space:]]*[=:]' \
      | tail -n 1 \
      | LC_ALL=C sed -E 's/^[[:space:]]*(export[[:space:]]+)?AUTH_TOKEN[[:space:]]*[=:][[:space:]]*//; s/[[:space:]]+$//' || true)"
  fi
  printf '%s\n' "$token"
}

# Print the auth token: the raw value of <relay_dir>/.env
# (agent_relay_read_env_token), else the preset AUTH_TOKEN
# (agent_relay_check_preset_token has judged it), else a freshly generated one.
# Status lines go to stderr.
agent_relay_resolve_token() {
  local relay_dir="$1" token
  token="$(agent_relay_read_env_token "$relay_dir")"
  if [ -n "$token" ]; then
    log "Using existing auth token" >&2
  elif [ -n "$AGENT_RELAY_PRESET_TOKEN" ]; then
    token="$AGENT_RELAY_PRESET_TOKEN"
    log "Using the auth token from AUTH_TOKEN" >&2
  else
    token="$(openssl rand -hex 32)"
    log "Generated auth token" >&2
  fi
  printf '%s\n' "$token"
}

# Print what docker compose env_file parsing reads from the RAW token value $1
# (as agent_relay_resolve_token returns it). DISPLAY ONLY (the summary
# banner): the .env line itself is never rewritten from this value.
# - Quoted with double quotes: the content between the quotes, with `\\`, `\"`
#   and `\$` unescaped; an optional `# comment` may follow the closing quote.
# - Quoted with single quotes: the content between the quotes, literal.
# - Unquoted: everything before the first ` #` (a literal space then `#`; a
#   `#` preceded only by a tab, or by nothing, is part of the value), trailing
#   space removed.
# - A value that starts with a quote but has no matching closing quote is
#   returned as is.
agent_relay_display_token() {
  local v="$1"
  local dq_re='^"((\\.|[^"\\])*)"[[:space:]]*(#.*)?$'
  local sq_re="^'([^']*)'[[:space:]]*(#.*)?\$"
  if [[ "$v" == \"* ]]; then
    if [[ "$v" =~ $dq_re ]]; then
      printf '%s\n' "${BASH_REMATCH[1]}" | sed -E 's/\\([\\"$])/\1/g'
    else
      printf '%s\n' "$v"
    fi
  elif [[ "$v" == \'* ]]; then
    if [[ "$v" =~ $sq_re ]]; then
      printf '%s\n' "${BASH_REMATCH[1]}"
    else
      printf '%s\n' "$v"
    fi
  else
    v="${v%% \#*}"
    v="${v%"${v##*[![:space:]]}"}"
    printf '%s\n' "$v"
  fi
}

# Stop the install, before it changes anything on the host, when an existing
# <relay_dir>/.env already holds a bearer token too short to stand behind the
# API: the value docker compose actually reads (the raw line minus its quotes or
# trailing comment, as agent_relay_display_token derives it) must be at least 32
# characters, the same floor src/config/env.ts enforces when the relay starts,
# so the installer never leaves an existing .env the relay refuses to boot on.
# Judged on the compose-read value, not the raw line, so quotes or an inline
# comment are not counted. The check does not imitate compose: a line whose
# length it cannot judge from the file is refused. That is a character outside
# printable ASCII anywhere in it, `$` or a backslash outside a single-quoted
# value, and a value that opens with a quote but is not enclosed by it (an
# unclosed quote, text after the closing quote).
# Without a .env, or without a token in it, there is nothing to check: the
# token is taken from AUTH_TOKEN or generated later, right before it is
# written. An unreadable .env stops the run (agent_relay_read_env_token). The
# message names the variable and the minimum and never echoes the value (only
# its length).
agent_relay_check_existing_token_length() {
  local relay_dir="$1" raw shown judged=1
  # A single quote preceded by a backslash does not close the value for compose.
  local sq_re="^'([^']*[^'\\\\])?'[[:space:]]*(#.*)?\$"
  local dq_re='^"[^"\\$]*"[[:space:]]*(#.*)?$'
  raw="$(agent_relay_read_env_token "$relay_dir")"
  [ -n "$raw" ] || return 0
  shown="$(agent_relay_display_token "$raw")"
  if printf '%s' "$raw" | LC_ALL=C grep -a '[^ -~]' >/dev/null; then
    judged=0
  elif [[ "$raw" == \'* ]]; then
    [[ "$raw" =~ $sq_re ]] || judged=0
  elif [[ "$raw" == \"* ]]; then
    [[ "$raw" =~ $dq_re ]] || judged=0
  elif [[ "$shown" == *'$'* || "$shown" == *\\* ]]; then
    judged=0
  fi
  if [ "$judged" -eq 0 ]; then
    err "AUTH_TOKEN in ${relay_dir}/.env cannot be checked: the file does not show how many characters docker compose reads (a character outside printable ASCII, a \$ or a backslash outside a single-quoted value, or quotes that do not enclose the whole value; a tab or a non-ASCII character in a comment on that line counts too). Set a new token (generate one with: openssl rand -hex 32), or, for a value of printable ASCII, put it in single quotes (compose then reads it literally, so clients must send exactly that), then re-run. Nothing was written or started."
  fi
  if [ "${#shown}" -lt 32 ]; then
    err "AUTH_TOKEN in ${relay_dir}/.env is too short: docker compose reads only ${#shown} characters, but the relay needs at least 32. Edit ${relay_dir}/.env, set AUTH_TOKEN to a value of at least 32 characters (generate one with: openssl rand -hex 32), then re-run. Nothing was written or started."
  fi
}

# Stop the install, before it changes any file or container, when AUTH_TOKEN was
# preset for this run and cannot be used: a character outside
# A-Z a-z 0-9 . _ ~ + / = -, fewer than 32 characters, or not the token that
# <relay_dir>/.env already holds (compared with the value docker compose reads,
# agent_relay_display_token, not with the raw line). Compose reads a value of
# these characters unquoted as it stands, so what is written is what is used.
# Runs after agent_relay_check_existing_token_length, which has refused a .env
# line that cannot be judged. No message carries a token value.
agent_relay_check_preset_token() {
  local relay_dir="$1" raw
  # C locale: the ranges below then match ASCII only.
  local LC_ALL=C
  [ -n "$AGENT_RELAY_PRESET_TOKEN" ] || return 0
  if ! [[ "$AGENT_RELAY_PRESET_TOKEN" =~ ^[A-Za-z0-9._~+/=-]+$ ]]; then
    err "AUTH_TOKEN set for this run has a character outside A-Z a-z 0-9 . _ ~ + / = -. Unset AUTH_TOKEN, or set it to such a value (generate one with: openssl rand -hex 32), then re-run. Nothing was written or started."
  fi
  if [ "${#AGENT_RELAY_PRESET_TOKEN}" -lt 32 ]; then
    err "AUTH_TOKEN set for this run is too short: ${#AGENT_RELAY_PRESET_TOKEN} characters, but the relay needs at least 32. Unset AUTH_TOKEN, or set it to a longer value (generate one with: openssl rand -hex 32), then re-run. Nothing was written or started."
  fi
  raw="$(agent_relay_read_env_token "$relay_dir")"
  [ -n "$raw" ] || return 0
  if [ "$AGENT_RELAY_PRESET_TOKEN" != "$(agent_relay_display_token "$raw")" ]; then
    err "AUTH_TOKEN is set for this run, but ${relay_dir}/.env holds another token, and the installer does not replace it. To keep the token of that file, unset AUTH_TOKEN and re-run. To rotate it, set AUTH_TOKEN in ${relay_dir}/.env to a new value of at least 32 characters (openssl rand -hex 32), run docker compose up -d --force-recreate in ${relay_dir}, and give the new token to every client. Nothing was written or started."
  fi
}

# Write <relay_dir>/.env: the bearer token must never be readable by group or
# other. Uses globals: AUTH_TOKEN, RELAY_PORT.
# - <relay_dir> is mode 700.
# - The file is built as a temp file in <relay_dir> under umask 077, chmod 600
#   and renamed over .env, so it is never group/other readable and a symlink
#   planted at .env is replaced, not followed.
# - Every line of an existing .env that is not a managed key (custom keys,
#   comments, blank lines) is carried over in order. The managed keys
#   (AUTH_TOKEN, APPS_DIR, PORT) are written AFTER them with the installer's
#   values: compose env_file parsing is last-wins, and a managed key repeated
#   in the old file is dropped as well. The merge is line-based.
# - A UTF-8 byte order mark at the start of the old file is not carried over
#   (agent_relay_env_content), so it cannot hide a managed key on line one.
# - The AUTH_TOKEN value is written as it was resolved (the raw value of the
#   old line, the preset AUTH_TOKEN, or a generated hex token), unmodified, so
#   the value is kept byte for byte across re-runs.
agent_relay_write_env() {
  local relay_dir="$1" env_file tmp content extra=""
  env_file="$relay_dir/.env"
  chmod 700 "$relay_dir"
  if [ -f "$env_file" ]; then
    [ -r "$env_file" ] || err "cannot read $env_file; fix its owner or mode and re-run"
    # Read apart from grep: in one pipeline a failed read would look like
    # grep's "nothing kept" and drop every custom line.
    content="$(agent_relay_env_content "$env_file")" || return 1
    # grep exits 1 when nothing is kept (fine); any other status is an error.
    extra="$(printf '%s\n' "$content" | grep -vE "$AGENT_RELAY_MANAGED_KEY_RE")" || [ $? -eq 1 ] || return 1
  fi
  tmp="$(umask 077 && mktemp "$relay_dir/.env.XXXXXX")" || return 1
  if ! {
    if [ -n "$extra" ]; then printf '%s\n' "$extra"; fi
    printf 'AUTH_TOKEN=%s\nAPPS_DIR=/apps\nPORT=%s\n' "$AUTH_TOKEN" "$RELAY_PORT"
  } > "$tmp" || ! chmod 600 "$tmp" || ! mv -f "$tmp" "$env_file"; then
    rm -f "$tmp"
    return 1
  fi
}

# ── In-container health wait ─────────────────────────────────────────────────
# Wait for the relay container to answer /health: <port> <seconds> [<interval>],
# an attempt, then a pause of <interval> seconds (default 1), until <seconds>
# have passed on the clock. No attempt starts after that, so the wait ends at
# most one attempt later.
# A relay that accepts the connection and never answers, or never stops
# sending, would hold an attempt forever. The limit is therefore inside the
# container (`timeout` around wget; wget's own -T does not end a reply that
# keeps arriving), because ending `docker exec` from the host leaves its process
# running there. Where the host has `timeout`, it also ends a Docker client
# that hangs.
# INT is trapped for the wait, because Ctrl-C during an attempt is otherwise
# lost: a host `timeout` runs the client in a process group of its own, and a
# client that gets the signal can exit 0, which reads as an answer. With the
# trap the installer exits 130 once the attempt ends. `timeout --foreground` is
# not the remedy: it brings that false success back.
# Returns 0 on the first answer, 1 when the time is up. Defined above the
# source-only guard so tests can shim docker on PATH.
agent_relay_wait_for_health() {
  local port="$1" seconds="$2" interval="${3:-1}"
  local start deadline
  local -a probe_cmd=(docker exec agent-relay timeout 3 wget -qO- "http://127.0.0.1:${port}/health")

  if command -v timeout >/dev/null 2>&1; then
    probe_cmd=(timeout 5 "${probe_cmd[@]}")
  fi

  trap 'exit 130' INT
  start=$(date +%s)
  deadline=$(( start + seconds ))
  while ! "${probe_cmd[@]}" >/dev/null 2>&1; do
    sleep "$interval"
    [ "$(date +%s)" -lt "$deadline" ] || { trap - INT; return 1; }
  done
  trap - INT
  log "Health check passed (took $(( $(date +%s) - start ))s)"
  return 0
}

# ── Public HTTPS route probe (warn only) ─────────────────────────────────────
# The post-install /health probe runs `docker exec` inside the relay container,
# which proves the relay answers itself but says nothing about the public route:
# ACME issuance is asynchronous, and a domain that does not resolve, a blocked
# port 80 or a typo in RELAY_DOMAIN leaves https://RELAY_DOMAIN dark while the
# install still reports success. Probe the route from the host instead:
# <url> <insecure 0|1> <seconds> [<interval>], one request every <interval>
# seconds (default 3) for up to <seconds>. curl is preferred, wget is the
# fallback, and every attempt is bounded to 5 s on both (--max-time 5; wget
# -T 5 -t 1) so one hanging request cannot block the window.
# Returns 0 on the first success, 1 when the window expires, 2 when
# the host has neither tool (the caller keeps the plain banner in that case;
# a plain 1 is the only one that rewords it). Never fails the install.
# Defined above the source-only guard so tests can shim curl/wget on PATH and
# call it with a fast interval.
agent_relay_probe_https_route() {
  local url="$1" insecure="$2" seconds="$3" interval="${4:-3}"
  local probe_tool deadline
  local -a probe_cmd

  if command -v curl >/dev/null 2>&1; then
    probe_tool=curl
    probe_cmd=(curl -fsS --max-time 5)
    [ "$insecure" = "1" ] && probe_cmd+=(-k)
  elif command -v wget >/dev/null 2>&1; then
    probe_tool=wget
    probe_cmd=(wget -q -T 5 -t 1 -O /dev/null)
    [ "$insecure" = "1" ] && probe_cmd+=(--no-check-certificate)
  else
    warn "Neither curl nor wget is installed: cannot probe ${url}."
    return 2
  fi
  probe_cmd+=("$url")

  deadline=$(( $(date +%s) + seconds ))
  while ! "${probe_cmd[@]}" >/dev/null 2>&1; do
    [ "$(date +%s)" -ge "$deadline" ] && return 1
    if [ "$interval" != "0" ]; then
      sleep "$interval"
    fi
  done
  log "HTTPS route answered (${probe_tool})"
  return 0
}

# Is <bind> a loopback host bind, i.e. one that only the host itself can reach,
# so the firewall has nothing to open and no RELAY_BIND advice is needed?
# Loopback addresses are 127.0.0.1 (IPv4) and ::1 (IPv6). The effective bind
# reaching here is the value agent_relay_relay_bind returns: RELAY_BIND (already
# validated by validate_value, whose '[0-9a-fA-F:.]+' pattern rejects the
# bracketed form, so a bind-qualified IPv6 literal arrives bare as ::1, never as
# [::1]) or the 0.0.0.0 fallback. Both loopback forms are matched exactly; any
# other address (0.0.0.0, ::, 10.0.0.5, and equivalent spellings such as
# 0:0:0:0:0:0:0:1 or 127.0.0.2) is treated as not loopback. Returns 0 for a
# loopback bind and 1 otherwise; call it in an if (safe under set -e).
agent_relay_bind_is_loopback() {
  case "$1" in
    127.0.0.1|::1) return 0 ;;
    *) return 1 ;;
  esac
}

# Space-separated list of host firewall ports (ufw form, e.g. "80/tcp 443/tcp")
# that must be open for the relay to be reachable, given:
#   $1 mode         greenfield | existing-traefik | port-only
#   $2 tls_route    1 when a greenfield TLS route exists, 0 otherwise (ignored by
#                   the other modes)
#   $3 bind         effective host bind of the published plain-HTTP port (the one
#                   the compose port line actually uses, from agent_relay_relay_bind)
#   $4 port         RELAY_PORT
# Rules: a TLS route (greenfield with route, or existing-traefik, whose existing
# proxy fronts the relay) needs 80/443; a plain-HTTP bind that is not loopback
# needs RELAY_PORT; a loopback-only relay (no route, bind 127.0.0.1 or ::1) needs
# nothing. Empty output means there is nothing to open, so the caller skips the
# UFW hint. Always exits 0 (callers capture it in a command substitution under
# set -e). Defined above the source-only guard so tests can exercise it directly.
agent_relay_ufw_ports() {
  local mode="$1" tls_route="$2" bind="$3" port="$4"
  case "$mode" in
    greenfield)
      if [ "$tls_route" = "1" ]; then
        printf '80/tcp 443/tcp'
      elif ! agent_relay_bind_is_loopback "$bind"; then
        printf '%s/tcp' "$port"
      fi
      ;;
    existing-traefik)
      printf '80/tcp 443/tcp'
      ;;
    port-only)
      if ! agent_relay_bind_is_loopback "$bind"; then
        printf '%s/tcp' "$port"
      fi
      ;;
  esac
  return 0
}

# The UFW hint text for the ports agent_relay_ufw_ports named that UFW does not
# list. Every port the installer publishes (Traefik 80/443, the plain RELAY_PORT)
# is published by Docker, and with Docker's default iptables integration those
# packets are NAT-forwarded in the FORWARD path and never reach UFW's INPUT
# rules, so a missing `ufw allow` does not close them and `ufw allow` does not
# open or restrict them. The text therefore leads with that, names the ways to
# restrict the plain port when it is published on a non-loopback bind (loopback
# being 127.0.0.1 or ::1, see agent_relay_bind_is_loopback; the ways are
# RELAY_BIND and the DOCKER-USER chain), and offers `ufw allow` only for the cases where
# UFW does gate the ports (Docker iptables integration off, rootless Docker,
# host networking). Prints to stderr through warn; always exits 0.
#   $1 mode     resolved RELAY_MODE
#   $2 bind     effective bind from agent_relay_relay_bind
#   $3 port     RELAY_PORT
#   $4 missing  space-separated port specs UFW does not list (non-empty)
# Defined above the source-only guard so tests can drive every row.
agent_relay_ufw_hint() {
  local mode="$1" bind="$2" port="$3" missing="$4"
  local allow_cmd="" port_spec
  warn "UFW is active and does not list these port(s): ${missing}"
  warn "Docker publishes them through its own iptables rules, which bypass UFW's INPUT rules: with Docker's default settings they are reachable from the network whether or not UFW allows them, and UFW rules do not restrict them."
  case "$mode" in
    greenfield|port-only)
      if ! agent_relay_bind_is_loopback "$bind"; then
        warn "The plain-HTTP port ${port}/tcp is published on ${bind}. To restrict it, re-run with RELAY_BIND=127.0.0.1 (use the HTTPS route or a local reverse proxy as the way in), or add rules to Docker's DOCKER-USER iptables chain (they see the container port after NAT; see Docker's packet filtering and firewalls documentation)."
      fi
      ;;
  esac
  for port_spec in $missing; do
    allow_cmd="${allow_cmd}sudo ufw allow ${port_spec}; "
  done
  warn "Only if Docker's iptables integration is off (\"iptables\": false in daemon.json), Docker runs rootless, or the proxy uses host networking, UFW gates these ports; then run this to open them:"
  echo -e "    ${YELLOW}${allow_cmd% }${NC}" >&2
  echo "" >&2
  return 0
}

# The post-install HTTPS route probe decision as data, so the call site holds
# no condition of its own. Prints one word: "skip" (no TLS route was created,
# do not probe), or the insecure flag "0" / "1" for agent_relay_probe_https_route.
# Rules, highest winner first:
#   - existing-traefik always routes RELAY_DOMAIN through the existing proxy:
#     probe (0), whatever TRAEFIK_CA says (it is ignored outside greenfield).
#     The proxy's certificate is the operator's own choice, so certificate
#     checks stay on.
#   - greenfield: probe only when a TLS route exists (the single predicate
#     agent_relay_greenfield_tls_route: RELAY_DOMAIN plus TRAEFIK_EMAIL or
#     TRAEFIK_CA=self-signed), otherwise skip. The certificate then comes from
#     the TRAEFIK_CA resolver, and every CA other than the production
#     letsencrypt one (staging, pebble, self-signed) serves a certificate the
#     host does not trust, so the probe needs the insecure flag 1 there; only
#     letsencrypt probes verified (0).
#   - every other mode (port-only, unresolved auto): skip.
# Uses globals: RELAY_MODE, RELAY_DOMAIN, TRAEFIK_EMAIL, TRAEFIK_CA. Prints
# the word; always exits 0. Defined above the source-only guard so tests can
# drive every row.
agent_relay_https_probe_plan() {
  case "$RELAY_MODE" in
    existing-traefik)
      printf '0'
      ;;
    greenfield)
      if agent_relay_greenfield_tls_route; then
        if [ "$TRAEFIK_CA" = "letsencrypt" ]; then
          printf '0'
        else
          printf '1'
        fi
      else
        printf 'skip'
      fi
      ;;
    *)
      printf 'skip'
      ;;
  esac
}

# ── Source-only guard ────────────────────────────────────────────────────────
# Sourcing with INSTALL_SH_SOURCE_ONLY=1 stops here so tests can inject
# id/docker shims and call the above functions directly without side effects.
# `return` exits the sourced script; the `exit 0` fallback covers a direct run
# where `return` is invalid. shellcheck can't see that indirect path (SC2317).
# shellcheck disable=SC2317
if [ "${INSTALL_SH_SOURCE_ONLY:-}" = "1" ]; then return 0 2>/dev/null || exit 0; fi

# ── Pre-checks ─────────────────────────────────────────────────────────────
agent_relay_detect_dirs

if ! grep -qiE 'ubuntu|debian' /etc/os-release 2>/dev/null; then
  warn "This script is tested on Ubuntu 22.04+ and Debian 12+. Proceed with caution."
fi

case "$RELAY_MODE" in
  auto|greenfield|existing-traefik|port-only) ;;
  *) err "Invalid RELAY_MODE='$RELAY_MODE'. Expected: auto | greenfield | existing-traefik | port-only" ;;
esac

validate_value RELAY_DOMAIN        "$RELAY_DOMAIN"        '[A-Za-z0-9.-]+'
validate_value TRAEFIK_NETWORK     "$TRAEFIK_NETWORK"     '[A-Za-z0-9._-]+'
validate_value TRAEFIK_CERTRESOLVER "$TRAEFIK_CERTRESOLVER" '[A-Za-z0-9_-]+'
validate_value RELAY_BIND          "$RELAY_BIND"          '[0-9a-fA-F:.]+'
validate_value TRAEFIK_EMAIL       "$TRAEFIK_EMAIL"       '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]+'
agent_relay_validate_relay_port
validate_value PEBBLE_URL          "$PEBBLE_URL"          '[A-Za-z0-9._:/~?=&%-]+'
agent_relay_validate_traefik_image
agent_relay_validate_apps_dir

# The token checks stand with the other early validations: they run before the
# first change point of the run (Step 1 installs Docker when missing). A relay
# started on a token shorter than 32 characters does not come up
# (src/config/env.ts refuses it), and a preset AUTH_TOKEN that the run would
# not use must not pass for the token in use, so the operator hears both before
# anything is installed, created or started.
agent_relay_check_existing_token_length "$RELAY_DIR"
agent_relay_check_preset_token "$RELAY_DIR"

case "$TRAEFIK_CA" in
  letsencrypt|staging|pebble|self-signed) ;;
  *) err "Invalid TRAEFIK_CA='$TRAEFIK_CA'. Expected: letsencrypt | staging | pebble | self-signed" ;;
esac

# ── Step 1: Docker ─────────────────────────────────────────────────────────
if command -v docker &>/dev/null; then
  log "Docker already installed ($(docker --version | awk '{print $3}'))"
  # Note: NONROOT=1 is only set when docker info succeeded in
  # agent_relay_detect_dirs, which implies docker is on PATH.
  # So non-root always reaches this branch — no separate elif needed.
else
  info "Installing Docker..."
  curl -fsSL https://get.docker.com | bash
  systemctl enable --now docker
  log "Docker installed"
fi

if ! docker compose version &>/dev/null; then
  err "Docker Compose plugin not available. Install Docker Compose v2."
fi
log "Docker Compose available"

# ── Step 2: Detect host state (for auto mode + reporting) ──────────────────
# Returns the name of the docker container publishing :80, or empty.
detect_port80_container() {
  docker ps --format '{{.Names}}\t{{.Ports}}' 2>/dev/null \
    | awk -F'\t' '$2 ~ /:80->/ { print $1; exit }'
}

# Matches `traefik`, `traefik:*`, `*/traefik`, `*/traefik:*`.
is_traefik_image() {
  case "$1" in
    traefik|traefik:*|*/traefik|*/traefik:*) return 0 ;;
    *) return 1 ;;
  esac
}

is_traefik_container() {
  local name="$1"
  local image
  image=$(docker inspect --format '{{.Config.Image}}' "$name" 2>/dev/null || true)
  is_traefik_image "$image"
}

# Returns the name of the first Traefik container attached to the given
# network, or empty if none are. Guards existing-traefik mode against a
# dangling network where Traefik was torn down.
traefik_container_on_network() {
  local net="$1" name image
  docker ps --filter "network=${net}" --format '{{.Names}}' 2>/dev/null \
    | while IFS= read -r name; do
        [ -z "$name" ] && continue
        image=$(docker inspect --format '{{.Config.Image}}' "$name" 2>/dev/null || true)
        if is_traefik_image "$image"; then
          echo "$name"
          return 0
        fi
      done
}

# First non-default network of a container (skips bridge/host/none).
get_container_network() {
  local name="$1"
  docker inspect --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}
{{end}}' "$name" 2>/dev/null \
    | grep -vxE 'bridge|host|none' \
    | head -n1
}

# Best-effort: pull the first certresolver name from the Traefik container's
# command args (`--certificatesresolvers.<name>.acme…`). Falls back to the
# TRAEFIK_CERTRESOLVER env default if nothing matches.
detect_cert_resolver() {
  local name="$1"
  docker inspect --format '{{range .Config.Cmd}}{{.}}
{{end}}' "$name" 2>/dev/null \
    | grep -oE -- '--certificatesresolvers\.[^.]+\.acme' \
    | head -n1 \
    | sed -E 's/^--certificatesresolvers\.([^.]+)\.acme$/\1/'
}

# Who owns :80? Prints one of:
#   free
#   traefik:<container>
#   docker:<container>
#   proc:<processname>
#   unknown
port80_owner() {
  local container proc
  container=$(detect_port80_container)
  if [ -n "$container" ]; then
    if is_traefik_container "$container"; then
      printf 'traefik:%s\n' "$container"
    else
      printf 'docker:%s\n' "$container"
    fi
    return
  fi
  # Not a docker container — check with ss for any other listener.
  if ! command -v ss &>/dev/null; then
    # iproute2 missing (very unusual on Ubuntu/Debian). Can't tell if :80 is
    # free without docker evidence; be conservative and report unknown so
    # auto-mode falls back through the non-traefik branch instead of
    # silently greenfielding on top of whatever is there.
    echo "unknown"
    return
  fi
  local listener
  listener=$(ss -tlnp 2>/dev/null | awk '$4 ~ /:80$/' | head -n1)
  if [ -z "$listener" ]; then
    echo "free"
    return
  fi
  proc=$(echo "$listener" | grep -oP 'users:\(\("\K[^"]+' | head -n1 || true)
  if [ -n "$proc" ]; then
    printf 'proc:%s\n' "$proc"
  else
    echo "unknown"
  fi
}

# ── Step 3: Resolve RELAY_MODE (auto → concrete) ───────────────────────────
OWNER="$(port80_owner)"
OWNER_KIND="${OWNER%%:*}"
OWNER_NAME="${OWNER#*:}"
[ "$OWNER_KIND" = "$OWNER_NAME" ] && OWNER_NAME=""

if [ "$RELAY_MODE" = "auto" ]; then
  case "$OWNER_KIND" in
    free)
      RELAY_MODE="greenfield"
      info "Detection: port 80 free → mode=greenfield"
      ;;
    traefik)
      # If the Traefik we're seeing is the one we provisioned on an earlier
      # greenfield run (container named 'traefik' with our /opt/traefik
      # compose on disk), stay in greenfield so the compose shape doesn't
      # silently flip between runs (ports → expose, etc.).
      if [ "$OWNER_NAME" = "traefik" ] && [ -f "/opt/traefik/docker-compose.yml" ]; then
        RELAY_MODE="greenfield"
        info "Detection: own Traefik from prior greenfield install on :80 → mode=greenfield (rerun-stable)"
      else
        RELAY_MODE="existing-traefik"
        info "Detection: existing Traefik container '${OWNER_NAME}' on :80 → mode=existing-traefik"
      fi
      ;;
    docker|proc|unknown)
      owner_label="${OWNER_NAME:-<unknown>}"
      if [ -n "$RELAY_DOMAIN" ]; then
        echo ""
        err "$(cat <<BANNER
Port 80 is owned by: ${owner_label}

RELAY_MODE=auto refuses to continue because RELAY_DOMAIN='${RELAY_DOMAIN}' is set
and we cannot route it through an unknown reverse proxy without your input.

Options:
  (a) Free the port (stop the process/container on :80) and re-run.
  (b) Run with RELAY_MODE=port-only for no-TLS access on RELAY_BIND:${RELAY_PORT}.
  (c) Run with RELAY_MODE=existing-traefik (plus TRAEFIK_NETWORK / TRAEFIK_CERTRESOLVER
      overrides if needed) if '${owner_label}' is actually your reverse proxy.

No changes have been written yet.
BANNER
)"
      else
        RELAY_MODE="port-only"
        info "Detection: port 80 owned by '${owner_label}' and RELAY_DOMAIN unset → mode=port-only"
      fi
      ;;
  esac
fi

# ── Step 4: Mode-specific validation ───────────────────────────────────────
# Warn when TRAEFIK_CA or PEBBLE_URL is set but the resolved mode is not
# greenfield — these env vars are silently ignored outside greenfield.
if [ "$RELAY_MODE" != "greenfield" ] && { [ "$TRAEFIK_CA" != "letsencrypt" ] || [ -n "$PEBBLE_URL" ]; }; then
  warn "TRAEFIK_CA and PEBBLE_URL only affect greenfield mode (resolved mode: ${RELAY_MODE}). They are ignored in this install."
fi
case "$RELAY_MODE" in
  greenfield)
    if [ -n "$RELAY_DOMAIN" ] && [ -z "$TRAEFIK_EMAIL" ] && [ "$TRAEFIK_CA" != "self-signed" ]; then
      warn "RELAY_DOMAIN='${RELAY_DOMAIN}' but TRAEFIK_EMAIL is empty — Let's Encrypt will not issue a certificate."
      warn "Set TRAEFIK_EMAIL=you@example.com and re-run, or use RELAY_MODE=port-only for a loopback bind; leaving RELAY_DOMAIN unset alone keeps greenfield and serves plain HTTP on all interfaces."
    fi
    if [ "$TRAEFIK_CA" = "pebble" ] && [ -z "$PEBBLE_URL" ]; then
      err "TRAEFIK_CA=pebble requires PEBBLE_URL (the URL of your Pebble CA server, e.g. https://pebble:14000/dir)."
    fi
    ;;
  existing-traefik)
    [ -n "$RELAY_DOMAIN" ] || err "RELAY_MODE=existing-traefik requires RELAY_DOMAIN (the FQDN the existing Traefik should route to this relay)."
    # If the user left TRAEFIK_NETWORK at default and we detected a Traefik
    # container on :80, adopt its primary network automatically. User-supplied
    # overrides always win.
    if [ "$TRAEFIK_NETWORK_EXPLICIT" = "0" ] \
       && [ "$OWNER_KIND" = "traefik" ] && [ -n "$OWNER_NAME" ]; then
      detected_net=$(get_container_network "$OWNER_NAME" || true)
      if [ -n "$detected_net" ] && [ "$detected_net" != "$TRAEFIK_NETWORK" ]; then
        info "Adopting existing Traefik network '${detected_net}' (override with TRAEFIK_NETWORK=…)."
        TRAEFIK_NETWORK="$detected_net"
      fi
    fi
    if ! docker network inspect "$TRAEFIK_NETWORK" &>/dev/null; then
      err "TRAEFIK_NETWORK='${TRAEFIK_NETWORK}' does not exist. Override with TRAEFIK_NETWORK=<name of existing Traefik's network>."
    fi
    traefik_on_net=$(traefik_container_on_network "$TRAEFIK_NETWORK" || true)
    if [ -z "$traefik_on_net" ]; then
      err "TRAEFIK_NETWORK='${TRAEFIK_NETWORK}' exists but no Traefik container is attached. RELAY_MODE=existing-traefik needs a running Traefik on that network to route '${RELAY_DOMAIN}'. Bring up your Traefik first, or use RELAY_MODE=greenfield / port-only."
    fi
    # Best-effort resolver detection — informational only, user override wins.
    if [ -n "$traefik_on_net" ]; then
      detected_resolver=$(detect_cert_resolver "$traefik_on_net" || true)
      if [ -n "$detected_resolver" ] && [ "$detected_resolver" != "$TRAEFIK_CERTRESOLVER" ]; then
        info "Detected cert resolver '${detected_resolver}' on '${traefik_on_net}' (configured: '${TRAEFIK_CERTRESOLVER}'). Set TRAEFIK_CERTRESOLVER='${detected_resolver}' if labels don't match."
      fi
    fi
    ;;
  port-only)
    if [ -n "$RELAY_DOMAIN" ]; then
      warn "RELAY_DOMAIN='${RELAY_DOMAIN}' is set but RELAY_MODE=port-only — domain routing is ignored in this mode."
    fi
    ;;
esac

# ── Step 5: pre-write guards, then Traefik bootstrap (greenfield only) ──────
# Both guards run before Step 6 writes anything, in the modes whose compose
# writer rewrites <RELAY_DIR>/docker-compose.yml from this run's variables
# (greenfield and port-only); each guard self-gates on the mode again, so
# existing-traefik and an unresolved auto are never refused. A resolved
# port-only re-run writes no TLS labels whatever RELAY_DOMAIN says, so it is
# refused here when the existing file has a TLS router for the relay (its bind
# always comes from this run's RELAY_BIND and is not checked). In
# greenfield the guard also sits above the bootstrap, so a refused re-run leaves
# the Traefik compose file alone as well.
if [ "$RELAY_MODE" = "greenfield" ] || [ "$RELAY_MODE" = "port-only" ]; then
  agent_relay_check_greenfield_compat
  agent_relay_relay_compose_guard "$RELAY_DIR"
fi

if [ "$RELAY_MODE" = "greenfield" ]; then
  agent_relay_bootstrap_traefik "/opt/traefik"
fi

# ── Step 6: agent-relay ────────────────────────────────────────────────────
mkdir -p "$RELAY_DIR" "$APPS_DIR"

# APPS_DIR host/container contract, guarding the APPS_DIR mismatch failure class. The relay's own
# compose file (below) bind-mounts the HOST's APPS_DIR at /apps, and the
# relay's .env (below) pins APPS_DIR=/apps — the in-container view. The
# relay then runs `docker compose` for DEPLOYED apps from INSIDE that same
# container (DooD, via the mounted docker.sock): the docker daemon always
# resolves those apps' compose bind-mount sources against the HOST
# filesystem, never the relay container's view. So the host's /apps must be
# the SAME directory as $APPS_DIR, or the daemon silently auto-creates
# missing bind-mount sources as empty directories while deploys report
# success. See "APPS_DIR host/container contract" in docs/operations.md.
if [ "$APPS_DIR" != "/apps" ]; then
  if [ -L /apps ]; then
    apps_link_target="$(readlink -f /apps 2>/dev/null || true)"
    apps_dir_resolved="$(readlink -f "$APPS_DIR" 2>/dev/null || echo "$APPS_DIR")"
    if [ "$apps_link_target" = "$apps_dir_resolved" ]; then
      log "/apps symlink already points at ${APPS_DIR}"
    else
      err "$(cat <<BANNER
/apps is a symlink but points at '${apps_link_target:-<broken link>}', not APPS_DIR='${APPS_DIR}'.

The relay runs docker compose for deployed apps INSIDE its own container
(DooD). The docker daemon resolves bind-mount sources for those apps
against the HOST filesystem, so the HOST /apps must be the SAME directory
as APPS_DIR, or every deployed-app file bind-mount is silently
auto-created by docker as an empty directory while deploys report
success (the APPS_DIR mismatch failure class).

Fix:
  sudo rm /apps
  sudo ln -s '${APPS_DIR}' /apps
BANNER
)"
    fi
  elif [ -e /apps ]; then
    err "$(cat <<BANNER
/apps already exists and is not a symlink to APPS_DIR='${APPS_DIR}'.

The relay runs docker compose for deployed apps INSIDE its own container
(DooD). The docker daemon resolves bind-mount sources for those apps
against the HOST filesystem, so the HOST /apps must be the SAME directory
as APPS_DIR, or every deployed-app file bind-mount is silently
auto-created by docker as an empty directory while deploys report
success (the APPS_DIR mismatch failure class).

Fix: move whatever is at /apps out of the way (inspect it first — it may
hold data that running containers still mount), then re-run, or symlink
manually:
  sudo mv /apps /apps.pre-relay-\$(date +%Y%m%d)
  sudo ln -s '${APPS_DIR}' /apps
BANNER
)"
  else
    if ln -s "$APPS_DIR" /apps 2>/dev/null; then
      log "Created symlink /apps -> ${APPS_DIR} (required so the docker daemon on the host resolves deployed-app bind mounts against the same /apps the relay sees — see docs/operations.md)"
    else
      err "Could not create symlink /apps -> ${APPS_DIR} (permission denied?). Create it manually and re-run: sudo ln -s '${APPS_DIR}' /apps"
    fi
  fi
fi

# Preserve the existing token, else take the preset AUTH_TOKEN, else generate
# one. The first two were checked against the 32-character floor in the
# pre-checks; a generated token always passes it.
AUTH_TOKEN="$(agent_relay_resolve_token "$RELAY_DIR")"

agent_relay_write_env "$RELAY_DIR"

# Build compose file. Three shapes, driven by RELAY_MODE.
agent_relay_write_relay_compose "$RELAY_DIR"

# Broken-existing-relay cleanup (v0.3.0). Idempotency today is fragile:
# a half-running relay container from a prior failed install can block
# the new one on port conflict. If the operator sets
# RELAY_FORCE_RECREATE=1 we forcibly remove the existing container
# before bringing the new compose up. Without the flag we detect the
# state and suggest it.
if docker ps -a --format '{{.Names}} {{.Status}}' | grep -q '^agent-relay '; then
  existing_status=$(docker ps -a --format '{{.Names}} {{.Status}}' | awk '$1 == "agent-relay" { $1=""; sub(/^ /, ""); print; exit }')
  if [ "${RELAY_FORCE_RECREATE:-}" = "1" ]; then
    info "RELAY_FORCE_RECREATE=1 — removing existing agent-relay container (was: ${existing_status})"
    docker rm -f agent-relay >/dev/null 2>&1 || true
  elif ! echo "$existing_status" | grep -qE '^Up '; then
    warn "Existing 'agent-relay' container is not healthy: ${existing_status}"
    warn "If docker compose up fails below, re-run with RELAY_FORCE_RECREATE=1 to wipe it clean."
  fi
fi

# Pull the published image. The generated compose file has no `build:`
# field, so a failed pull is terminal — we surface the docker error and
# bail rather than pretending it can "build locally". The publish
# workflow in .github/workflows/publish.yml keeps ghcr.io/lannguyensi/
# agent-relay:latest current on every merge to main that changes
# something the image build reads, such as the Dockerfile or src/ (v*
# tags publish semver tags only). If the pull is still denied, the package
# is likely still Private (see the 0.2.0 CHANGELOG entry for the flip).
if ! docker compose -f "$RELAY_DIR/docker-compose.yml" pull; then
  err "Failed to pull ghcr.io/lannguyensi/agent-relay. If this says 'denied', the package is private — set its visibility to Public at https://github.com/users/LanNguyenSi/packages/container/agent-relay/settings (one-time, after first publish)."
fi
docker compose -f "$RELAY_DIR/docker-compose.yml" up -d
log "agent-relay started (mode=${RELAY_MODE})"

# Post-install health probe (v0.3.0). Previously install.sh ended at
# "started, here's your URL" without verifying the relay actually
# answered. A container that crashes on boot would be reported as
# successful to deploy-panel's wizard. Probe the container's /health
# endpoint via `docker exec` (works in all three modes — existing-
# traefik exposes the port internally only, so host curl wouldn't
# reach it). 15s covers the typical cold-start window.
info "Waiting for relay to answer /health…"
if ! agent_relay_wait_for_health "$RELAY_PORT" 15; then
  warn "Relay did not answer /health within 15s. Diagnostics:"
  # A Docker that hangs must not keep a failed install from ending: each call
  # gets the host limit of the health probe, where the host has `timeout`.
  diag_cmd=(docker)
  if command -v timeout >/dev/null 2>&1; then
    diag_cmd=(timeout 5 "${diag_cmd[@]}")
  fi
  "${diag_cmd[@]}" ps --filter "name=agent-relay" --format '  {{.Names}}: {{.Status}}' >&2 || true
  echo "  --- last 20 log lines ---" >&2
  "${diag_cmd[@]}" logs --tail 20 agent-relay 2>&1 | sed 's/^/    /' >&2 || true
  err "Install finished but health check failed. See logs above."
fi

# Public HTTPS route probe (warn only), runs only when this install created a
# TLS route: agent_relay_https_probe_plan decides from RELAY_MODE, RELAY_DOMAIN,
# TRAEFIK_EMAIL and TRAEFIK_CA (existing-traefik always, greenfield when the
# Traefik labels exist) and prints the insecure flag to go with it: every
# greenfield CA other than letsencrypt (staging, pebble, self-signed) serves a
# certificate the host does not trust, so there the probe runs with certificate
# checks off. The result never fails the install: it only rewords the banner
# below.
HTTPS_ROUTE_RC=0
probe_plan="$(agent_relay_https_probe_plan)"
if [ "$probe_plan" != "skip" ]; then
  info "Probing the public HTTPS route https://${RELAY_DOMAIN}/health (up to 30s)…"
  agent_relay_probe_https_route "https://${RELAY_DOMAIN}/health" "$probe_plan" 30 || HTTPS_ROUTE_RC=$?
fi

# ── Step 7: Print connection info ──────────────────────────────────────────
HOST_IP=$(hostname -I 2>/dev/null | awk '{print $1}')
HOST_IP="${HOST_IP:-<set-host-ip>}"

case "$RELAY_MODE" in
  greenfield)
    # The HTTPS URL is only true when the TLS route exists (same condition as
    # the Traefik labels in agent_relay_write_relay_compose); otherwise the
    # published plain-HTTP port is the only way in.
    if agent_relay_greenfield_tls_route; then
      RELAY_URL="https://${RELAY_DOMAIN}"
      GREENFIELD_TLS_ROUTE=1
    else
      RELAY_URL="http://${HOST_IP}:${RELAY_PORT}"
      GREENFIELD_TLS_ROUTE=0
    fi
    ;;
  existing-traefik)
    RELAY_URL="https://${RELAY_DOMAIN}"
    ;;
  port-only)
    # Always advertise the host IP so consumers (deploy-panel, operators on
    # another machine) have a routable URL. If RELAY_BIND=127.0.0.1 the URL
    # is NOT reachable from outside — the caller is expected to either re-run
    # with RELAY_BIND=0.0.0.0 or to front the loopback bind with a separate
    # reverse proxy. The loopback-bind warning block below makes this loud.
    RELAY_URL="http://${HOST_IP}:${RELAY_PORT}"
    ;;
esac

echo ""
echo -e "${CYAN}════════════════════════════════════════════════════════════${NC}"
# rc 1 = the public route stayed dark for the whole window. rc 2 (no curl and
# no wget on the host) already warned inside the probe, so the banner keeps the
# plain ready line there.
if [ "$HTTPS_ROUTE_RC" = "1" ]; then
  # existing-traefik fronts the relay with the Traefik container attached to
  # TRAEFIK_NETWORK (traefik_on_net, validated above), so name that one; the
  # owner of port 80 may be something else when the mode was set explicitly.
  if [ "$RELAY_MODE" = "existing-traefik" ] && [ -n "${traefik_on_net:-}" ]; then
    proxy_logs_hint="docker logs ${traefik_on_net}"
  else
    proxy_logs_hint="docker logs traefik"
  fi
  echo -e "${YELLOW} agent-relay started, but the HTTPS route https://${RELAY_DOMAIN} is not answering yet:${NC}"
  echo -e "   check DNS for RELAY_DOMAIN, that port 80 reaches this host (ACME), and \`${proxy_logs_hint}\`,"
  echo -e "   or the host cannot reach its own public address (hairpin NAT): check from another machine."
else
  echo -e "${GREEN} agent-relay is ready!${NC}"
fi
echo -e "${CYAN}════════════════════════════════════════════════════════════${NC}"
echo ""
echo -e "  Mode:  ${CYAN}${RELAY_MODE}${NC}"
echo -e "  URL:   ${CYAN}${RELAY_URL}${NC}"
# printf %s keeps backslashes in the token literal (echo -e would expand them).
printf '  Token: %b%s%b\n' "$YELLOW" "$(agent_relay_display_token "$AUTH_TOKEN")" "$NC"
echo ""
if [ "$RELAY_MODE" = "greenfield" ] && [ "$TRAEFIK_CA" = "self-signed" ]; then
  echo -e "  ${YELLOW}Self-signed TLS:${NC} Traefik uses its built-in self-signed certificate."
  echo -e "  Your browser and curl will warn about an untrusted certificate."
  echo -e "  Accept the security exception manually, or pass -k / --insecure to curl."
  echo ""
fi
if [ "$RELAY_MODE" = "greenfield" ]; then
  if [ "$GREENFIELD_TLS_ROUTE" = "1" ]; then
    if [ "$RELAY_BIND_SET" = "1" ]; then
      echo -e "  Plain-HTTP port ${RELAY_PORT} is published on ${RELAY_BIND} (RELAY_BIND). Use the HTTPS URL above."
    else
      echo -e "  Plain-HTTP port ${RELAY_PORT} is published on ${RELAY_BIND} only; use the HTTPS URL above"
      echo -e "  from other hosts, or re-run with RELAY_BIND=0.0.0.0 to expose the plain port."
    fi
  elif [ "$RELAY_BIND_SET" = "1" ]; then
    echo -e "  ${YELLOW}No TLS route.${NC} Plain HTTP on ${RELAY_BIND}:${RELAY_PORT}."
    if [ "$RELAY_BIND" = "127.0.0.1" ]; then
      echo -e "  ${YELLOW}Loopback bind:${NC} the URL above is NOT reachable from outside this host."
    fi
  else
    echo -e "  ${YELLOW}No TLS route.${NC} Plain HTTP on all interfaces, port ${RELAY_PORT}."
  fi
  echo ""
fi
if [ "$RELAY_MODE" = "port-only" ]; then
  echo -e "  ${YELLOW}Port-only mode: no TLS.${NC}"
  echo -e "  Bind: ${RELAY_BIND}:${RELAY_PORT}."
  if [ "$RELAY_BIND" = "127.0.0.1" ]; then
    echo -e "  ${YELLOW}Loopback bind:${NC} the URL above is NOT reachable from outside this host."
    echo -e "  Front it with a local reverse proxy, or re-run with RELAY_BIND=0.0.0.0"
    echo -e "  if deploy-panel should reach it directly."
  else
    echo -e "  If this host is reachable from the internet, ensure a firewall or"
    echo -e "  reverse proxy handles TLS termination for :${RELAY_PORT}."
  fi
  echo ""
fi
echo -e "  Health:    curl -s \$URL/health"
echo -e "  API:       curl -s -H 'Authorization: Bearer \$TOKEN' \$URL/api/apps"
echo -e "  MCP:       \$URL/mcp"
echo ""
echo -e "  Apps dir:  ${APPS_DIR}"
echo -e "  Config:    ${RELAY_DIR}/.env"
echo ""
echo -e "  ${CYAN}Add to deploy-panel:${NC}"
echo -e "    Name:       $(hostname)"
echo -e "    Host:       ${HOST_IP}"
echo -e "    Relay URL:  ${RELAY_URL}"
printf '    Relay Token: %s\n' "$(agent_relay_display_token "$AUTH_TOKEN")"
echo ""

# Firewall hint (v0.3.0). Many fresh VPS images ship with UFW enabled +
# default-deny, so an operator expects a missing `ufw allow` to keep a port
# closed. That does not hold for the ports this installer publishes: Docker
# publishes them with its own iptables rules, which bypass UFW's INPUT rules,
# so they are reachable whether or not UFW allows them (see
# agent_relay_ufw_hint for the wording and the ways to restrict the plain
# port). The hint is printed when UFW is active and does not list a port the
# installer publishes; it never changes firewall policy itself, a root
# installer mutating firewall policy without explicit consent is too aggressive.
#
# firewalld / iptables detection is out of scope here; those will hit
# different failure shapes and the warning would drift from the
# actual fix. File as follow-up if needed.
if command -v ufw &>/dev/null && ufw status 2>/dev/null | grep -q "^Status: active"; then
  # Ports the installer publishes on the host, checked against UFW's rules: a TLS
  # route is published on 80/443; a non-loopback plain-HTTP bind publishes
  # RELAY_PORT; a loopback-only relay publishes nothing reachable. Empty list
  # means skip the hint. These are Docker-published ports: UFW's INPUT rules do
  # not gate them (see agent_relay_ufw_hint). The bind argument is
  # agent_relay_relay_bind, the single rule shared with the compose port line in
  # agent_relay_write_relay_compose.
  ports_needed="$(agent_relay_ufw_ports "$RELAY_MODE" "${GREENFIELD_TLS_ROUTE:-}" "$(agent_relay_relay_bind)" "$RELAY_PORT")"

  if [ -n "$ports_needed" ]; then
    missing=""
    for port_spec in $ports_needed; do
      # Match both v4 (`80/tcp   ALLOW`) and v6 (`80/tcp (v6)   ALLOW`)
      # ufw output shapes. An operator with a v6-only rule would trip
      # a spurious warning otherwise.
      if ! ufw status 2>/dev/null | grep -qE "^${port_spec%/*}(/${port_spec#*/})?( \(v6\))?\s+ALLOW"; then
        missing="${missing}${port_spec} "
      fi
    done
    if [ -n "$missing" ]; then
      agent_relay_ufw_hint "$RELAY_MODE" "$(agent_relay_relay_bind)" "$RELAY_PORT" "${missing% }"
    fi
  fi
fi
