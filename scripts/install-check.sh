#!/usr/bin/env bash
set -euo pipefail

branch=${1:-main}
images=(ubuntu:24.04 debian:13 archlinux:latest)
url=https://raw.githubusercontent.com/whyyagswhy/freebubbles/$branch/install.sh
old=https://nodejs.org/dist/v20.19.0/node-v20.19.0-linux-x64.tar.gz

prepare() {
  case $1 in
    arch*) echo 'pacman -Sy --noconfirm --needed curl >/dev/null 2>&1' ;;
    *) echo 'apt-get update -qq >/dev/null && apt-get install -y -qq curl ca-certificates >/dev/null 2>&1' ;;
  esac
  [[ $2 == none ]] || echo "curl -fsSL $old | tar -xz -C /usr/local --strip-components=1"
  echo 'useradd -m agent'
}

read -r -d '' steps <<'EOF' || true
set -euo pipefail
echo "system node: $(node --version 2>/dev/null || echo none)"
for run in first second; do
  start=$(date +%s)
  if [[ $run == first ]]; then setsid bash -c "curl -fsSL $URL | bash -s -- --branch $BRANCH" > /tmp/out 2>&1 </dev/null
  else curl -fsSL "$URL" | bash -s -- --branch "$BRANCH" > /tmp/out 2>&1; fi
  echo "$run install: $(($(date +%s) - start))s, node downloads: $(grep -c 'private Node' /tmp/out || true)"
done
cat /tmp/out
freebubbles=$HOME/.local/bin/freebubbles
"$freebubbles" --version
"$freebubbles" demo | head -3
"$freebubbles" --json status | grep -o '"next":.*'
ls -A "$HOME/.freebubbles" "$HOME/.freebubbles/cli"
EOF

file=$(mktemp)
trap 'rm -f -- "$file"' EXIT
printf '%s\n' "$steps" > "$file"
chmod 644 "$file"

for image in "${images[@]}"; do
  for node in none old; do
    echo "== $image, $node Node"
    docker run --rm -e URL="$url" -e BRANCH="$branch" -v "$file:/steps.sh:ro" "$image" \
      bash -c "$(prepare "$image" "$node"); su agent -c 'bash /steps.sh'"
  done
done
