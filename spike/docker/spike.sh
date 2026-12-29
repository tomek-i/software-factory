#!/usr/bin/env bash
# Throwaway: answers the questions of #307 that need Docker. Run from Git Bash on Windows:
#   spike/docker/spike.sh <worktree of this repo> <step>...
# Steps: image egress git bind volume checks capture kill login turn dotnet clean
# `login` and `turn` need CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) and spend subscription usage.
set -uo pipefail
export MSYS_NO_PATHCONV=1
here="$(cd "$(dirname "$0")" && pwd -W 2>/dev/null || pwd)"
tree="$(cd "$1" && pwd -W 2>/dev/null || pwd)"; shift
common="$(git -C "$tree" rev-parse --path-format=absolute --git-common-dir)"
name="$(basename "$(git -C "$tree" rev-parse --git-dir)")"
say() { printf '\n== %s\n' "$*"; }
timed() { local t=$SECONDS; "$@"; local code=$?; echo "-- exit $code after $((SECONDS - t)) s: ${*: -1}"; return $code; }
proxied=(--network factory-inside -e HTTPS_PROXY=http://factory-egress:3128 -e HTTP_PROXY=http://factory-egress:3128 -e NO_PROXY=localhost,127.0.0.1)
hardened=(--rm --init --cap-drop ALL --security-opt no-new-privileges --pids-limit 1024)

# Question 3: the worktree's .git file holds a Windows path, so the repo's .git goes to a fixed path and
# a rewritten .git file is laid over the worktree's (Sandcastle's ADR 0006).
overlay="$here/.git-overlay"
printf 'gitdir: /repo-git/worktrees/%s\n' "$name" > "$overlay"
bind=(-v "$tree:/work" -v "$common:/repo-git" -v "$overlay:/work/.git:ro")

for step in "$@"; do
  say "$step"
  case "$step" in
    image)
      timed docker build -t factory-base -f "$here/Dockerfile" "$here"
      docker image inspect factory-base --format '{{.Size}} bytes' ;;
    egress)
      docker network create --internal factory-inside 2>/dev/null
      docker rm -f factory-egress >/dev/null 2>&1
      docker run -d --name factory-egress -v "$here/squid.conf:/etc/squid/squid.conf:ro" ubuntu/squid:latest >/dev/null
      docker network connect factory-inside factory-egress; sleep 5
      for url in https://api.anthropic.com/ https://registry.npmjs.org/ https://example.com/ https://github.com/; do
        docker run "${hardened[@]}" "${proxied[@]}" factory-base python3 -c "
import urllib.request, urllib.error, sys
try: print('$url', 'reached', urllib.request.urlopen('$url', timeout=15).status)
except urllib.error.HTTPError as e: print('$url', 'reached', e.code)
except Exception as e: print('$url', 'blocked', e)"
      done
      # Without the proxy nothing at all may get out.
      docker run "${hardened[@]}" --network factory-inside factory-base python3 -c "
import socket
try: socket.create_connection(('1.1.1.1', 443), 5); print('direct: OPEN')
except Exception as e: print('direct: blocked', e)" ;;
    git)
      docker run "${hardened[@]}" "${bind[@]}" factory-base sh -c 'git config --global --add safe.directory /work; id -u; git status --short | head; git log -1 --oneline; git config core.autocrlf; stat -c "%a %U" package.json; git -c user.name=spike -c user.email=spike@localhost commit --allow-empty -qm "spike: from the container" && git log -1 --oneline'
      echo "read on the host:"; git -C "$tree" log -1 --oneline ;;
    bind)
      timed docker run "${hardened[@]}" "${proxied[@]}" "${bind[@]}" -v factory-spike-store:/home/node/.local factory-base sh -c 'pnpm install --frozen-lockfile'
      timed docker run "${hardened[@]}" "${bind[@]}" factory-base sh -c 'pnpm test:unit' ;;
    volume)
      timed docker run "${hardened[@]}" -v factory-spike-work:/work -v "$common:/repo-git:ro" factory-base sh -c "git config --global --add safe.directory /repo-git; git clone -q --no-hardlinks /repo-git . && git checkout -q $(git -C "$tree" rev-parse HEAD)"
      timed docker run "${hardened[@]}" "${proxied[@]}" -v factory-spike-work:/work -v factory-spike-store:/home/node/.local factory-base sh -c 'pnpm install --frozen-lockfile'
      timed docker run "${hardened[@]}" -v factory-spike-work:/work factory-base sh -c 'pnpm test:unit'
      # Commits come back to the host as a bundle.
      docker run "${hardened[@]}" -v factory-spike-work:/work factory-base sh -c 'git -c user.name=spike -c user.email=spike@localhost commit --allow-empty -qm "spike: from the volume"; git bundle create - HEAD~1..HEAD' > "$here/.bundle" && git -C "$tree" bundle verify "$here/.bundle" ;;
    checks)
      for check in 'pnpm run lint' 'pnpm run typecheck' 'pnpm run build' 'pnpm run test'; do
        timed docker run "${hardened[@]}" "${proxied[@]}" -v factory-spike-work:/work factory-base sh -c "$check" 2>&1 | tail -n 15
      done ;;
    capture)
      docker run -d --name factory-spike-app --init -e PORT=4555 -p 127.0.0.1:4555:4555 factory-base node -e 'require("http").createServer((q,r)=>r.end("from the container")).listen(process.env.PORT,"0.0.0.0")' >/dev/null
      sleep 2; curl -s http://127.0.0.1:4555/; echo; docker rm -f factory-spike-app >/dev/null ;;
    kill)
      # Killing the docker client, as killTree does, must be shown to stop (or not stop) what runs inside.
      docker run --rm --init --name factory-spike-kill factory-base sh -c 'sleep 300 & sleep 300' & client=$!
      sleep 5; kill -9 $client; sleep 2
      echo "after killing the client: $(docker ps -q -f name=factory-spike-kill | wc -l) container(s) left"
      timed docker kill factory-spike-kill; sleep 1
      echo "after docker kill: $(docker ps -q -f name=factory-spike-kill | wc -l) left" ;;
    login | turn)
      [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] || { echo "CLAUDE_CODE_OAUTH_TOKEN is not set: run 'claude setup-token' first"; continue; }
      flags=(-p --output-format stream-json --verbose --model sonnet --setting-sources "" --strict-mcp-config --mcp-config '{"mcpServers":{}}' --disable-slash-commands)
      if [ "$step" = login ]; then
        # The token goes by name, so it is not in any command line. What does claude write to disk?
        echo 'Reply with the word ready.' | docker run -i "${hardened[@]}" "${proxied[@]}" -e CLAUDE_CODE_OAUTH_TOKEN factory-base sh -c 'claude "$@"; echo "exit $?"; find ~ -newer /etc/hostname -type f | head -20; grep -rl "$CLAUDE_CODE_OAUTH_TOKEN" ~ && echo "TOKEN ON DISK" || echo "token not on disk"' sh "${flags[@]}"
      else
        echo 'In docs/usage.md, find one typo or unclear sentence and fix it. Commit it as "docs: clarify usage".' | timed docker run -i "${hardened[@]}" "${proxied[@]}" -e CLAUDE_CODE_OAUTH_TOKEN -v factory-spike-work:/work factory-base claude "${flags[@]}" --dangerously-skip-permissions | tee "$here/.turn.jsonl" | tail -n 1
        docker run "${hardened[@]}" -v factory-spike-work:/work factory-base git log -2 --stat --oneline
      fi ;;
    dotnet)
      timed docker build -t factory-dotnet -f "$here/dotnet.Dockerfile" "$here"
      docker image inspect factory-dotnet --format '{{.Size}} bytes' ;;
    clean)
      docker rm -f factory-egress factory-spike-app factory-spike-kill 2>/dev/null
      docker volume rm factory-spike-work factory-spike-store; docker network rm factory-inside
      docker image rm factory-dotnet factory-base; rm -f "$overlay" "$here/.bundle" "$here/.turn.jsonl" ;;
    *) echo "unknown step $step" ;;
  esac
done
