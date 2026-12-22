FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src/ src/
RUN npm run build

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
# docker-cli-buildx is load-bearing: without the buildx plugin, Compose v5
# warns "requires buildx plugin" and falls back to the legacy builder,
# which cannot reuse the BuildKit layer cache. Builds that were fully
# cached then rebuild from scratch and can exceed the 300 s runExec step
# timeout.
# tini is PID 1 so orphaned grandchildren of git/docker/sh steps (reparented
# to PID 1 when their parent is killed or exits first) are reaped. Node as
# PID 1 only reaps children it spawned itself, so without an init those
# orphans stay defunct until the container restarts. -s makes tini a
# subreaper, so it also works when it is not PID 1 (for example under
# `docker run --init` or compose `init: true`).
RUN apk add --no-cache git openssh-client docker-cli docker-cli-compose docker-cli-buildx tini
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist dist/
ARG RELAY_REVISION=""
ENV RELAY_REVISION=$RELAY_REVISION
EXPOSE 8222
# Makes a hung relay visible (docker ps, docker inspect, compose up --wait).
# Docker does not restart an unhealthy container; this does not self-heal.
# Shell form so ${PORT} expands at run time (the app reads PORT, default 8222).
# A blank PORT (unset, empty, or only spaces, tabs, CR and LF: exactly the four
# characters the tr -d below strips) probes 8222, exactly what the relay does
# with it: the blank test strips those characters from a copy of the value, the
# probe URL keeps the raw text, which the relay only ever accepts as plain
# decimal digits. Whitespace outside those four characters (a no-break space,
# U+2028, a BOM) is not stripped here, so such a PORT would be probed as
# written; the relay refuses it at start-up instead, so no container runs with
# a probe target and a listen port that differ.
# Traefik routes only to healthy containers: --start-interval probes every 2 s
# during the start period so the HTTPS route returns within seconds after a
# recreate instead of after the first 30 s interval (Docker 25+; older engines
# ignore it and probe after the interval).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --start-interval=2s --retries=3 CMD p=${PORT:-}; [ -n "$(printf '%s' "$p" | tr -d ' \t\n\r')" ] || p=8222; wget -qO- "http://127.0.0.1:$p/health" >/dev/null || exit 1
ENTRYPOINT ["/sbin/tini", "-s", "--"]
CMD ["node", "dist/index.js"]
