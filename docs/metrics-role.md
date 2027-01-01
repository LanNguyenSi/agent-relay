# Metrics role

With `RELAY_ROLE=metrics` the relay reports CPU, memory and disk of the machine it runs on, and nothing else. It is meant for a machine you want to watch but not deploy to, such as a workstation on a private network, and needs neither Docker, git nor an apps directory.

## What it can and cannot do

| Request | Token | Answer |
|---------|-------|--------|
| `GET /health` | No | `{"status":"ok"}` |
| `GET /api/health` | Yes | `status`, `version`, `revision`, `uptime`, `role` (`metrics`) and `platform` |
| `GET /api/system` | Yes | `cpu`, `memory`, `disk` and `uptime`, see [integration.md](integration.md#get-apisystem) |

Every other path or method is refused: `401` without the token under `/api` and `/mcp`, `404` otherwise. That covers the MCP endpoint and every app, deploy, rollback, env, log, preflight and self-update route. `HEAD` is refused too, and a path is matched as it was sent (an encoded or doubled slash or a trailing slash does not match).

The process does not load the deploy engine, the MCP server or the app services. It reads and writes no app directory, runs no start-up reconcile, runs nothing a request names and logs no requests. The only programs it starts are the fixed host-metric commands, without a shell: `free -m` and `df -h /` on Linux (it also reads `/proc/stat`), `vm_stat` on macOS, none on Windows.

This limit is in the code, not in the operating system: the process has the rights of the user it runs as. Run it as a user without administrator rights, and give it a token of its own, not the token of a relay that deploys, so that a token taken from this machine opens nothing else. The relay speaks plain HTTP.

## Settings

| Variable | Value |
|----------|-------|
| `RELAY_ROLE` | `metrics` |
| `LISTEN_HOST` | The IP address to listen on. Required in this role, the relay does not start without it. |
| `AUTH_TOKEN` | At least 32 characters. |
| `PORT` | Default `8222`. |

## Bind to a private network address

Set `LISTEN_HOST` to the address the machine has on the private network (VPN, tailnet or LAN), not to `0.0.0.0`, `::` or a public address. The token travels with every request, unencrypted unless the network itself encrypts (WireGuard and Tailscale do).

When the address is not there yet, for example because the tailnet comes up after the machine has started, or the port is taken, the relay writes `[relay] cannot listen: ...` and exits with code 1. The service manager set up below starts it again until the address exists.

A firewall on the machine may block incoming connections to `node`; allow the port for the private network only.

## Install

Needs Node.js 20.19+, 22.13+ or 24+ and a checkout or source archive of this repository.

```bash
npm ci
npm run build
```

The relay reads no `.env` file on its own; the setups below pass one to Node with `--env-file`. A variable that is already set in the environment wins over the file.

## macOS (launchd)

Create the token file, readable by your user only. Replace `100.64.0.10` with the private address of the machine.

```bash
mkdir -p ~/.config/agent-relay && chmod 700 ~/.config/agent-relay
(umask 077; printf 'RELAY_ROLE=metrics\nLISTEN_HOST=%s\nAUTH_TOKEN=%s\n' 100.64.0.10 "$(openssl rand -hex 32)" > ~/.config/agent-relay/metrics.env)
```

Save this as `~/Library/LaunchAgents/agent-relay.metrics.plist`. launchd expands neither `~` nor variables, so write full paths: your home directory in place of `/Users/you`, the output of `command -v node` for `node`, and the directory of the checkout.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>agent-relay.metrics</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>--env-file=/Users/you/.config/agent-relay/metrics.env</string>
    <string>/Users/you/agent-relay/dist/index.js</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/Users/you/Library/Logs/agent-relay-metrics.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/you/Library/Logs/agent-relay-metrics.log</string>
</dict>
</plist>
```

```bash
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/agent-relay.metrics.plist
launchctl print "gui/$(id -u)/agent-relay.metrics"
```

`KeepAlive` restarts the relay after every exit. A LaunchAgent runs while your user is logged in. To run it from boot without a login, install the file as a LaunchDaemon in `/Library/LaunchDaemons` instead (owned by `root`, with a `UserName` key naming your user). Stop and remove the agent with `launchctl bootout "gui/$(id -u)/agent-relay.metrics"`.

## Windows (autostart)

In PowerShell, create the token file and remove access for everyone but your account. Replace `100.64.0.10` with the private address of the machine. `-Encoding ascii` matters: a byte order mark would break the first line.

```powershell
$dir = "$env:USERPROFILE\agent-relay-config"
New-Item -ItemType Directory -Force $dir | Out-Null
$token = node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
"RELAY_ROLE=metrics", "LISTEN_HOST=100.64.0.10", "AUTH_TOKEN=$token" | Set-Content -Encoding ascii "$dir\metrics.env"
icacls "$dir\metrics.env" /inheritance:r /grant:r "${env:USERDOMAIN}\${env:USERNAME}:(R,W)"
```

Save this as `%USERPROFILE%\agent-relay-config\run-metrics.cmd`, with the directory of the checkout in place of `%USERPROFILE%\agent-relay`. The loop starts the relay again about ten seconds after it ends.

```bat
@echo off
:loop
node --env-file="%USERPROFILE%\agent-relay-config\metrics.env" "%USERPROFILE%\agent-relay\dist\index.js" >> "%USERPROFILE%\agent-relay-config\metrics.log" 2>&1
ping -n 11 127.0.0.1 >nul
goto loop
```

Register it to start when you log on. `-ExecutionTimeLimit` of zero keeps Task Scheduler from ending it after three days.

```powershell
$action = New-ScheduledTaskAction -Execute "$env:USERPROFILE\agent-relay-config\run-metrics.cmd"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName "agent-relay-metrics" -Action $action -Trigger $trigger -Settings $settings
Start-ScheduledTask -TaskName "agent-relay-metrics"
```

Registering may need an elevated PowerShell. Windows Firewall needs an inbound rule for the port; limit it to the private network with `-RemoteAddress`:

```powershell
New-NetFirewallRule -DisplayName "agent-relay metrics" -Direction Inbound -Protocol TCP -LocalPort 8222 -RemoteAddress 100.64.0.0/10 -Action Allow
```

## In a container

The image runs the metrics role too, without the Docker socket or any mount. Inside the container listen on `0.0.0.0` (the image's health check asks `127.0.0.1`) and choose the private address on the host side of the published port. With the settings of the table in a file `metrics.env` (mode `600`):

```bash
docker run -d --name agent-relay-metrics --restart unless-stopped --env-file metrics.env -e LISTEN_HOST=0.0.0.0 -p 100.64.0.10:8222:8222 ghcr.io/lannguyensi/agent-relay:latest
```

The values are then the container's view: `disk` is the filesystem of the container's root, and `platform` is `linux`.

## Where the token is stored

| Setup | File | Rights |
|-------|------|--------|
| macOS | `~/.config/agent-relay/metrics.env` | `600`, in a `700` directory |
| Windows | `%USERPROFILE%\agent-relay-config\metrics.env` | your account only (`icacls` above) |
| Container | the `--env-file` and the container's configuration | `600` for the file; anyone who may run `docker inspect` reads the configuration |

The plist and the script name the file and hold no token. The relay never prints the token. To change it, edit the file and restart the relay.

## Update

There is no self-update in this role. In the checkout:

```bash
git pull
npm ci
npm run build
```

Then restart the relay. On macOS: `launchctl kickstart -k "gui/$(id -u)/agent-relay.metrics"`. On Windows, end the `node` process that holds the port; the loop starts the new build:

```powershell
Get-NetTCPConnection -LocalPort 8222 -State Listen | ForEach-Object { Stop-Process -Id $_.OwningProcess }
```

For the container: `docker pull`, then remove it and run it again.
