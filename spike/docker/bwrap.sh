#!/usr/bin/env bash
# Throwaway, question 10: runs this repo's install and checks under Bubblewrap in WSL2, on the Linux filesystem.
#   bwrap.sh <repo git dir, as seen from WSL> <commit>
# Expects ~/factory-spike/root (bubblewrap unpacked) and ~/factory-spike/node, so nothing is installed system-wide.
set -uo pipefail
base=~/factory-spike; here="$(cd "$(dirname "$0")" && pwd)"
export PATH="$base/node/bin:$base/root/usr/bin:/usr/bin:/bin" COREPACK_HOME=$base/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0
cp "$here/proxy.mjs" "$base/proxy.mjs"; mkdir -p "$base/home" "$base/sock"
corepack enable
rm -rf "$base/work"; git -c safe.directory='*' clone -q "$1" "$base/work" && git -C "$base/work" checkout -q "$2"
# The second call fetches the native pnpm binary.
(cd "$base/work" && corepack install && pnpm --version)
rm -f "$base/sock/proxy"; node "$base/proxy.mjs" proxy "$base/sock/proxy" & proxy=$!
trap 'kill $proxy' EXIT; sleep 1
timed() { local t=$SECONDS; "$@"; local code=$?; echo "-- exit $code after $((SECONDS - t)) s: ${*: -1}"; }
inside() {
  bwrap --die-with-parent --new-session --unshare-all --cap-drop ALL --clearenv \
    --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
    --ro-bind /etc/ssl /etc/ssl --ro-bind /etc/passwd /etc/passwd --proc /proc --dev /dev --tmpfs /tmp \
    --ro-bind "$base/node" /opt/node --ro-bind "$base/root/usr/bin/rg" /opt/bin/rg --ro-bind "$base/corepack" /opt/corepack \
    --ro-bind "$base/proxy.mjs" /opt/proxy.mjs --bind "$base/sock" /sock --bind "$base/home" /home/agent --bind "$base/work" /work \
    --setenv PATH /opt/node/bin:/opt/bin:/usr/bin:/bin --setenv HOME /home/agent --setenv COREPACK_HOME /opt/corepack --setenv NODE_USE_ENV_PROXY 1 \
    --setenv HTTPS_PROXY http://127.0.0.1:3128 --setenv HTTP_PROXY http://127.0.0.1:3128 --setenv NO_PROXY localhost,127.0.0.1 \
    --chdir /work sh -c "node /opt/proxy.mjs bridge /sock/proxy & sleep 0.3; $1"
}
echo "== isolation"
inside 'ls /home /mnt /opt 2>&1; for u in registry.npmjs.org example.com; do python3 -c "
import urllib.request,sys
try: print(sys.argv[1], urllib.request.urlopen(\"https://\"+sys.argv[1]+\"/\",timeout=15).status)
except Exception as e: print(sys.argv[1], e)" $u; done
env -u HTTPS_PROXY python3 -c "
import socket
try: socket.create_connection((\"1.1.1.1\",443),5); print(\"direct: OPEN\")
except Exception as e: print(\"direct: blocked\", e)"'
echo "== timings"
timed inside 'pnpm install --frozen-lockfile'
timed inside 'pnpm test:unit'
for check in 'pnpm run lint' 'pnpm run typecheck' 'pnpm run build' 'pnpm run test'; do timed inside "$check" 2>&1 | tail -n 60; done
