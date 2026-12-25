// The environment of every process the relay starts (runExec in exec.ts).
//
// A child gets the variables listed here, with the values the relay process
// has, and nothing else of the relay's environment. The relay's own settings
// (AUTH_TOKEN, PORT, APPS_DIR and whatever else its `.env` holds) are not for
// hooks, git or docker, and docker compose puts a variable of its process
// environment before the app's `.env` when it interpolates a compose file.
//
// Names are matched exactly, never by a prefix. Left out on purpose, beside
// the relay's own settings: RELAY_*, NODE_*; GIT_DIR, GIT_WORK_TREE and
// GIT_INDEX_FILE, which would redirect every git call; COMPOSE_FILE,
// COMPOSE_PROJECT_NAME, COMPOSE_PROFILES and COMPOSE_ENV_FILES, which are
// settings of one app.
//
// docs/operations.md lists the same names for operators.

const PASSED_ON: ReadonlySet<string> = new Set(
  [
    // process and locale
    "PATH HOME USER LOGNAME SHELL TMPDIR TZ TERM",
    "LANG LANGUAGE LC_ALL LC_CTYPE LC_NUMERIC LC_TIME LC_COLLATE LC_MONETARY LC_MESSAGES",
    "LC_PAPER LC_NAME LC_ADDRESS LC_TELEPHONE LC_MEASUREMENT LC_IDENTIFICATION",
    "XDG_CONFIG_HOME XDG_RUNTIME_DIR SSL_CERT_FILE SSL_CERT_DIR",
    // proxy
    "HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY http_proxy https_proxy no_proxy all_proxy",
    // ssh and git
    "SSH_AUTH_SOCK GIT_SSH GIT_SSH_COMMAND GIT_SSH_VARIANT GIT_ASKPASS GIT_TERMINAL_PROMPT",
    "GIT_ALLOW_PROTOCOL GIT_SSL_CAINFO GIT_SSL_CAPATH",
    "GIT_CONFIG_GLOBAL GIT_CONFIG_SYSTEM GIT_CONFIG_NOSYSTEM GIT_CONFIG_COUNT",
    "GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL",
    // docker
    "DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG DOCKER_CERT_PATH DOCKER_TLS DOCKER_TLS_VERIFY",
    "DOCKER_API_VERSION DOCKER_BUILDKIT DOCKER_DEFAULT_PLATFORM DOCKER_AUTH_CONFIG",
    // build
    "BUILDKIT_HOST BUILDKIT_PROGRESS BUILDX_BUILDER BUILDX_CONFIG",
    "COMPOSE_PARALLEL_LIMIT COMPOSE_BAKE COMPOSE_PROGRESS COMPOSE_ANSI",
  ]
    .join(" ")
    .split(" "),
);

/** The entries of git's environment configuration, counted by GIT_CONFIG_COUNT. */
const NUMBERED_GIT_CONFIG = /^GIT_CONFIG_(KEY|VALUE)_[0-9]+$/;

/**
 * The environment for one child process. Read from `process.env` at each call,
 * so a variable changed while the relay runs is passed on as it is now.
 */
export function childEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => PASSED_ON.has(name) || NUMBERED_GIT_CONFIG.test(name)),
  );
}
