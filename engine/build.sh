#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob
umask 077

kt_version=2.5.0
kt_url=https://github.com/JetBrains/kotlin/releases/download/v$kt_version/kotlin-compiler-$kt_version.zip
kt_sha=eed3e0c994d7588d27f74e80c5623a97118006d78ed2c5bb756af97903815a27
adapter_sha=3d7cb4c30fb8b867b2c1a58f407195ba36f9ecf02a905dc4b5bcb5b12ad2a075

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
    ob_sha=ef0ee2a75e95f215858347cce8e7bdb4451bf4a3a906fedc73824eca0d9d2447 ;;
  linux-x64)
    arch=x64
    ob_sha=fa22fc8c856520147de0c1e044f20ef9d213d711b90e93011d75eac9578567cc ;;
  *) die 'Live mode requires Linux x64 or ARM64.' ;;
esac
ob_url=https://github.com/OpenBubbles/site/releases/download/v2.0.0%2B206/OpenBubbles-2.0.0%2B236-linux-$arch.tar.gz

src=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)

dest=${1:-${FREEBUBBLES_ENGINE:-"$HOME/.freebubbles/engine"}}
mkdir -p -- "$dest"
dest=$(CDPATH='' cd -- "$dest" && pwd -P)
[[ $dest != *:* ]] || die "Destination cannot contain ':' because Java uses it to separate classpath entries."
exec 9<"$dest"
flock 9
installed=$dest/OpenBubbles
previous=$installed/previous
if [[ -e $installed || -L $installed ]]; then
  [[ ! -L $installed && -f $installed/.archive-sha256 && $(<"$installed/.archive-sha256") =~ ^[0-9a-f]{64}$ ]] ||
    die "Existing engine files are not managed by this installer. Use a fresh destination."
fi

# The new lib folder moves in last. Until then, the whole old engine is in $previous.
restore() {
  if [[ ! -e $installed/lib && -d $previous/lib ]]; then
    if [[ -f $previous/daemon.jar ]] && ! cmp -s -- "$previous/daemon.jar" "$dest/daemon.jar"; then
      mv -fT -- "$previous/daemon.jar" "$dest/daemon.jar" || return
    fi
    if [[ -f $previous/.archive-sha256 ]]; then
      mv -fT -- "$previous/.archive-sha256" "$installed/.archive-sha256" || return
    fi
    mv -T -- "$previous/lib" "$installed/lib" || return
  fi
  rm -rf -- "$previous"
}

work=$(mktemp -d -- "$dest/.build.XXXXXXXX")
cleanup() {
  trap '' HUP INT TERM
  restore || true
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
restore

if ! $compile; then
  cp -- "$src/daemon.jar" "$work/daemon.jar"
  verify "$work/daemon.jar" "$adapter_sha"
fi

ob=$installed
if $refresh || ! complete "$ob" || [[ $(<"$ob/.archive-sha256") != "$ob_sha" ]]; then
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

if [[ -d $work/OpenBubbles && -d $installed ]]; then
  mkdir -- "$previous"
  cp -p -- "$installed/.archive-sha256" "$previous/.archive-sha256"
  [[ ! -f $dest/daemon.jar ]] || cp -p -- "$dest/daemon.jar" "$previous/daemon.jar"
  [[ ! -e $installed/lib ]] || mv -T -- "$installed/lib" "$previous/lib"
fi
cmp -s -- "$work/daemon.jar" "$dest/daemon.jar" ||
  mv -fT -- "$work/daemon.jar" "$dest/daemon.jar"
if [[ -d $work/OpenBubbles && -d $installed ]]; then
  mv -fT -- "$work/OpenBubbles/.archive-sha256" "$installed/.archive-sha256"
  mv -T -- "$work/OpenBubbles/lib" "$installed/lib"
elif [[ -d $work/OpenBubbles ]]; then
  mv -T -- "$work/OpenBubbles" "$installed"
fi

lib=$installed/lib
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
