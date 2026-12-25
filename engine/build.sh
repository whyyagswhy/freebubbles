#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob
umask 077

kt_version=2.5.0
kt_url=https://github.com/JetBrains/kotlin/releases/download/v$kt_version/kotlin-compiler-$kt_version.zip
kt_sha=eed3e0c994d7588d27f74e80c5623a97118006d78ed2c5bb756af97903815a27
adapter_sha=cae46b3124d8b80feb04b4d35e293c62d297512948bfe710d64b50e8b0481d06

die() {
  printf 'build.sh: %s\n' "$*" >&2
  exit 1
}

verify() {
  [[ $(sha256sum < "$1") == "$2  -" ]] || die "SHA-256 mismatch for ${1##*/}."
}

fetch() {
  printf 'Downloading %s\n' "${1##*/}" >&2
  node --input-type=module - "$1" "$3" <<'JS'
import { createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
const response = await fetch(process.argv[2])
if (!response.ok || !response.url.startsWith('https:')) throw Error(`Download failed: ${response.status}`)
await pipeline(response.body, createWriteStream(process.argv[3], { flags: 'wx' }))
JS
  verify "$3" "$2"
}

# The first start of this engine keeps a copy of the saved sign-in. Without room for that, stop while the old engine is still in place.
room_for_state() {
  local session=${FREEBUBBLES_HOME:-"$HOME/.local/share/freebubbles"}/openbubbles/session.json state=${FREEBUBBLES_STATE:-} size trial
  [[ -n $state || ! -f $session ]] || state=$(node -p 'JSON.parse(fs.readFileSync(process.argv[1], "utf8")).state ?? ""' "$session")
  [[ -f $state/account.plist ]] || return 0
  state=$(CDPATH='' cd -- "$state" && pwd -P)
  [[ $state/ != "$dest/OpenBubbles/"* ]] || die "Your sign-in is in $state, which an update replaces. Nothing was changed. Move it out of $dest/OpenBubbles first."
  [[ ! -e $state/state-version ]] || return 0
  size=$(du -sk --exclude=logs "$state" 2>/dev/null | cut -f1) || true
  if trial=$(mktemp -- "$state-before-209.XXXXXXXX") && exec 8> "$trial" && rm -f -- "$trial" &&
     head -c "$((${size:-1024} * 1024))" /dev/urandom >&8; then
    exec 8>&-
  else
    printf 'build.sh: %s\n' "No room to keep a copy of your sign-in next to $state. Nothing was changed. Free disk space, check that you can write there, and try again." >&2
    exit 3
  fi
}

complete() {
  [[ -f $1/lib/app/backend-jvm.jar && -x $1/lib/runtime/bin/java ]]
}

if [[ ${1:-} == --help ]]; then
  printf 'Usage: %s [--compile|--refresh] [destination]\n' "$0"
  exit 0
fi
compile=false
refresh=false
if [[ ${1:-} == --compile ]]; then compile=true; shift; fi
if [[ ${1:-} == --refresh ]]; then refresh=true; shift; fi
(( $# <= 1 )) || die "Usage: $0 [--compile|--refresh] [destination]"
case $(node -p 'process.platform + "-" + process.arch') in
  linux-arm64)
    arch=aarch64
    ob_sha=eeaf0236c14c7ab21e9edb2608f30c128e9b7986c8b6481eeb7f7e39eb09f79a ;;
  linux-x64)
    arch=x64
    ob_sha=e8e1be3f45f1de29539eec5d39bad9891723af1e020584e689024eb6227229c2 ;;
  *) die 'Live mode requires Linux x64 or ARM64.' ;;
esac
ob_url=https://github.com/OpenBubbles/site/releases/download/v2.0.0%2B209/OpenBubbles-2.0.0%2B236-linux-$arch.tar.gz

src=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)

dest=${1:-${FREEBUBBLES_ENGINE:-"$HOME/.freebubbles/engine"}}
mkdir -p -- "$dest"
dest=$(CDPATH='' cd -- "$dest" && pwd -P)
[[ $dest != *:* ]] || die "Destination cannot contain ':' because Java uses it to separate classpath entries."
exec 9<"$dest"
flock 9
# A build that was killed between two moves can hold the only runtime. Put it back before anything else can fail.
for left in "$dest"/.build.????????; do
  [[ -d $left && ! -L $left && -f $left/.freebubbles-build ]] || continue
  if [[ ! -d $dest/OpenBubbles && -d $left/previous ]]; then
    mv -T -- "$left/previous" "$dest/OpenBubbles"
    [[ ! -f $left/previous.jar ]] || mv -T -- "$left/previous.jar" "$dest/daemon.jar"
  fi
  rm -rf -- "$left"
done
work=$(mktemp -d -- "$dest/.build.XXXXXXXX")
touch "$work/.freebubbles-build"
replacing=false
published=false
cleanup() {
  if $replacing && ! $published && [[ -f $work/daemon.jar ]]; then
    if [[ ! -d $work/OpenBubbles && -d $dest/OpenBubbles ]]; then
      mv -T -- "$dest/OpenBubbles" "$work/OpenBubbles" || return
    fi
    if [[ -d $work/previous ]]; then
      mv -T -- "$work/previous" "$dest/OpenBubbles" || return
    fi
    if [[ -f $work/previous.jar ]]; then
      ln -- "$work/previous.jar" "$dest/daemon.jar" || return
    fi
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if ! $compile; then
  cp -- "$src/daemon.jar" "$work/daemon.jar"
  verify "$work/daemon.jar" "$adapter_sha"
fi

ob=$dest/OpenBubbles
if [[ -e $ob || -L $ob ]]; then
  [[ ! -L $ob && -f $ob/.archive-sha256 && $(<"$ob/.archive-sha256") =~ ^[0-9a-f]{64}$ ]] ||
    die "Existing engine files are not managed by this installer. Use a fresh destination."
fi
if $refresh || ! complete "$ob" || [[ $(<"$ob/.archive-sha256") != "$ob_sha" ]]; then
  room_for_state
  fetch "$ob_url" "$ob_sha" "$work/openbubbles.tar.gz"
  tar -xzf "$work/openbubbles.tar.gz" -C "$work" \
    --exclude='OpenBubbles/lib/app/javafx-web-*.jar' \
    --exclude='OpenBubbles/lib/app/skiko-awt-runtime-all-*.jar' \
    OpenBubbles/lib/app OpenBubbles/lib/runtime
  ob=$work/OpenBubbles
  printf '%s\n' "$ob_sha" > "$ob/.archive-sha256"
fi
complete "$ob" || die 'The OpenBubbles archive is incomplete.'

if $compile; then
  if [[ -z ${JAVA_HOME:-} ]]; then
    javac=$(command -v javac) || die 'Install JDK 21 or set JAVA_HOME to its location.'
    javac=$(readlink -f -- "$javac")
    JAVA_HOME=${javac%/bin/javac}
  fi
  export JAVA_HOME
  kt_home=$dest/kotlinc-$kt_version
  compiler=$kt_home/bin/kotlinc
  if [[ ! -x $compiler ]]; then
    command -v unzip >/dev/null || die 'Install unzip to download the Kotlin compiler, or install kotlinc.'
    fetch "$kt_url" "$kt_sha" "$work/kotlin.zip"
    unzip -q "$work/kotlin.zip" -d "$work"
    compiler=$work/kotlinc/bin/kotlinc
  fi
  jars=("$ob/lib/app/"*.jar)
  classpath=$(IFS=:; printf '%s' "${jars[*]}")
  "$compiler" -jdk-home "$JAVA_HOME" -jvm-target 21 -classpath "$classpath" \
    -Xfriend-paths="$ob/lib/app/ui-jvm.jar" \
    -d "$work/daemon.jar" "$src"/*.kt
  [[ ! -d $work/kotlinc ]] || mv -T -- "$work/kotlinc" "$kt_home"
fi

if [[ -d $work/OpenBubbles ]]; then
  replacing=true
  # The old adapter keeps no copy of the sign-in, so it must never run with the new runtime. Without an adapter nothing starts.
  [[ ! -f $dest/daemon.jar ]] || mv -T -- "$dest/daemon.jar" "$work/previous.jar"
  [[ ! -d $dest/OpenBubbles ]] || mv -T -- "$dest/OpenBubbles" "$work/previous"
  mv -T -- "$work/OpenBubbles" "$dest/OpenBubbles"
fi
cmp -s -- "$work/daemon.jar" "$dest/daemon.jar" ||
  mv -fT -- "$work/daemon.jar" "$dest/daemon.jar"
published=true

lib=$dest/OpenBubbles/lib
archive=$lib/runtime/lib/server/classes.jsa
if [[ ! -f $archive || $dest/daemon.jar -nt $archive ]]; then
  java=(timeout 30 "$lib/runtime/bin/java" -XX:+UseSerialGC -cp "$dest/daemon.jar:$lib/app/*")
  if mkdir "$work/empty" &&
     "${java[@]}" -Xshare:off -XX:DumpLoadedClassList="$work/classes" -Djna.library.path="$lib/app/resources" \
        DaemonKt "$work/empty" "$work/lock" </dev/null >/dev/null 2>&1 &&
     "${java[@]}" -Xshare:dump -XX:SharedClassListFile="$work/classes" -XX:SharedArchiveFile="$work/classes.jsa" \
        >/dev/null 2>&1; then
    mv -fT -- "$work/classes.jsa" "$archive" || true
  fi
fi
printf '%s\n' "$dest/daemon.jar"
