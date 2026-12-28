#!/usr/bin/env bash
set -euo pipefail
umask 077

readonly repo=whyyagswhy/freebubbles
readonly api=https://api.github.com
readonly node_version=24.24.0
readonly node_sha_x64=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937
readonly node_sha_mac_x64=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272
readonly node_sha_mac_arm64=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14
readonly node_sha_arm64=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8

die() {
  printf 'freebubbles install: %s\n' "$*" >&2
  exit 1
}

say() {
  printf '%s\n' "$*" >&2
}

usage() {
  cat <<'EOF'
Usage: install.sh [mac-code | --branch NAME | --update | --check-update | --uninstall | --help]

  (no option)      Install or upgrade the freebubbles CLI from GitHub main.
                   On Linux, also get a private Node.js into ~/.freebubbles/node
                   when the system one is missing or too old, then prepare
                   everything that does not need the owner.
  mac-code         On a Mac, print the activation code and leave nothing behind.
  --branch NAME    Install and track another branch instead of main.
  --update         Refresh the installed CLI from its tracked branch.
                   On Linux, also update an installed live engine.
  --check-update   Like --update, but exit 10 without changes when the branch
                   has not moved since the installed release.
  --uninstall      Remove the CLI and its private Node.js. Keep the engine, user data and PATH.

Exit codes: 0 installed or updated, 10 already current, 1 failure, 2 usage.
EOF
}

use_gh() {
  command -v gh >/dev/null 2>&1 && gh auth status --hostname github.com >/dev/null 2>&1
}

github() {
  local path=$1 accept=$2
  if $gh; then
    gh api --hostname github.com -H "Accept: $accept" "$path" ||
      die "GitHub request failed. Check the error above, network access and GitHub rate limits."
  else
    curl -q --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
      -H "Accept: $accept" -H 'X-GitHub-Api-Version: 2022-11-28' "$api/$path" ||
      die "GitHub request failed. Check the error above, network access and GitHub rate limits. Only if the repository is private: run 'gh auth login' with an account that has access."
  fi
}

remote_commit() {
  local sha ref=main
  if [[ $branch != main ]]; then
    ref=$(node -p 'encodeURIComponent(process.argv[1])' "refs/heads/$branch")
  fi
  sha=$(github "repos/$repo/commits/$ref" application/vnd.github.sha) || return 1
  [[ $sha =~ ^[0-9a-f]{40}$ ]] || die "GitHub returned an invalid commit for $repo $branch."
  printf '%s\n' "$sha"
}

installed_commit() {
  local file=$cli/current/.freebubbles-commit sha
  [[ -L $cli/current && -f $file ]] || return 0
  sha=$(<"$file")
  [[ ! $sha =~ ^[0-9a-f]{40}$ ]] || printf '%s\n' "$sha"
}

node_ready() {
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 &&
    node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 24 || (a === 24 && b >= 13) ? 0 : 1)' 2>/dev/null
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum < "$1"; else shasum -a 256 < "$1"; fi
}

unpack_node() {
  local dir=$1 build sha
  case $(uname -s)-$(uname -m) in
    Linux-x86_64|Linux-amd64) build=linux-x64 sha=$node_sha_x64 ;;
    Linux-aarch64|Linux-arm64) build=linux-arm64 sha=$node_sha_arm64 ;;
    Darwin-x86_64) build=darwin-x64 sha=$node_sha_mac_x64 ;;
    Darwin-arm64) build=darwin-arm64 sha=$node_sha_mac_arm64 ;;
    *) die 'Install Node.js 24.13 or newer with npm from https://nodejs.org/en/download, then run this again.' ;;
  esac
  command -v curl >/dev/null 2>&1 || die 'Install curl to download Node.js, then run this again.'
  curl -q --fail --silent --show-error --location --retry 3 --proto '=https' --tlsv1.2 \
    -o "$dir/node.tar.gz" "https://nodejs.org/dist/v$node_version/node-v$node_version-$build.tar.gz" ||
    die 'Node.js download failed. Check network access, then run this again.'
  [[ $(sha256 "$dir/node.tar.gz") == "$sha  -" ]] ||
    die 'The Node.js download does not match its pinned checksum. Nothing was installed.'
  mkdir -- "$dir/new"
  tar -xzf "$dir/node.tar.gz" -C "$dir/new" --strip-components=1 \
    --exclude='*/include' --exclude='*/share' ||
    die 'The Node.js archive could not be unpacked. Check free disk space.'
  "$dir/new/bin/node" --version >/dev/null ||
    die 'The downloaded Node.js does not start on this system. Install Node.js 24.13 or newer yourself, then run this again.'
}

mac_code() {
  local ref=$1 node=node file
  [[ $(uname -s) == Darwin ]] || die 'Run mac-code on a Mac. On Linux, run the installer with no option.'
  if ! xcode-select -p >/dev/null 2>&1 && [[ $(command -v python3 || true) == /usr/bin/python3 ]]; then
    xcode-select --install >/dev/null 2>&1 || true
    die "This Mac needs Apple's free Command Line Tools, which include Python 3.
  1. In the window that opened, click Install and wait until it finishes.
     No window? Open System Settings, General, Software Update.
  2. Run the same command again."
  fi
  temp=$(mktemp -d "${TMPDIR:-/tmp}/freebubbles.XXXXXXXX")
  trap 'rm -rf -- "$temp"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  if ! command -v node >/dev/null 2>&1 || ! node -e 'process.exit(parseInt(process.versions.node) >= 18 ? 0 : 1)' 2>/dev/null; then
    say 'Getting a temporary Node.js (about 50 MB). It is deleted when this finishes.'
    unpack_node "$temp"
    node=$temp/new/bin/node
  fi
  mkdir -- "$temp/src"
  printf '{"type":"module"}\n' > "$temp/package.json"
  for file in mac-code.js mac-hardware.mjs; do
    curl -q --fail --silent --show-error --location --retry 3 --proto '=https' --tlsv1.2 \
      -o "$temp/src/$file" "https://raw.githubusercontent.com/$repo/$ref/src/$file" ||
      die 'Download failed. Check network access, then run this again.'
  done
  TMPDIR=$temp "$node" "$temp/src/mac-code.js" mac-code
}

ensure_node() {
  local tree=$node_home/tree-a old=$node_home/tree-b
  if [[ -x $node_home/bin/node ]]; then
    PATH=$node_home/bin:$PATH
    [[ $1 == pinned && $("$node_home/bin/node" -p process.versions.node 2>/dev/null) != "$node_version" ]] || return 0
  elif node_ready; then
    return 0
  fi
  if [[ $(readlink -- "$node_home/bin/npm" 2>/dev/null) == ../tree-a/* ]]; then
    tree=$node_home/tree-b old=$node_home/tree-a
  fi
  say "Getting a private Node.js $node_version (about 55 MB). Your system Node.js does not change."
  node_stage=$tree
  rm -rf -- "$tree"
  mkdir -p -- "$tree"
  unpack_node "$tree"
  rm -f -- "$tree/node.tar.gz"
  mkdir -p -- "$node_home/bin"
  ln -s -- "../${tree##*/}/new/bin/npm" "$tree/npm"
  node_stage=''
  mv -f -- "$tree/npm" "$node_home/bin/npm"
  mv -f -- "$tree/new/bin/node" "$node_home/bin/node"
  rm -rf -- "$old"
  PATH=$node_home/bin:$PATH
}

check_owned() {
  local path=$1 target=$2
  [[ -e $path || -L $path ]] || return 0
  [[ -L $path && $(readlink -- "$path") == "$target" ]] ||
    die "$path already exists and is not a freebubbles link. Move it aside, then retry."
}

lock() {
  local held=$cli/.lock pid
  mkdir -p -- "$cli/releases"
  pid=$(readlink -- "$held" 2>/dev/null || true)
  if [[ $pid =~ ^[0-9]+$ ]] && { ! kill -0 "$pid" 2>/dev/null || [[ -n $(find "$held" -mmin +60 2>/dev/null) ]]; }; then
    rm -f -- "$held"
  fi
  if [[ -d $held ]] || ! ln -s -- "$$" "$held" 2>/dev/null; then
    pid=$(readlink -- "$held" 2>/dev/null || true)
    if [[ $pid =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
      die "Another freebubbles install is running (pid $pid)."
    fi
    die "$held exists but no running install owns it. If no install is running, remove it and retry."
  fi
  locked=$held
}

cleanup() {
  trap '' HUP INT TERM
  if [[ -n $node_stage ]]; then
    rm -rf -- "$node_stage"
    rm -d -- "$node_home" 2>/dev/null || true
  fi
  [[ -z $stage ]] || rm -rf -- "$stage"
  [[ -z $download ]] || rm -f -- "$download"
  [[ -z $locked ]] || rm -f -- "$locked"
}

swap_link() {
  local target=$1 link=$2 tmp
  tmp=$(dirname -- "$link")/.$(basename -- "$link").$$
  node -e '
const fs = require("node:fs")
const [target, tmp, link] = process.argv.slice(1)
fs.symlinkSync(target, tmp)
try { fs.renameSync(tmp, link) } catch (error) { fs.unlinkSync(tmp); throw error }
' "$target" "$tmp" "$link" || die "Cannot publish $link."
}

prune() {
  local keep=$1 previous=$2 dir name
  for dir in "$cli/releases"/*; do
    name=${dir##*/}
    [[ $name =~ ^[0-9a-f]{40}\.[A-Za-z0-9]+$ ]] || continue
    [[ ! -L $dir && -f $dir/.freebubbles-commit && $(<"$dir/.freebubbles-commit") == "${name%%.*}" ]] || continue
    [[ $name == "$keep" || $name == "$previous" ]] || rm -rf -- "$dir"
  done
}

path_line() {
  case ":$PATH:" in *":$bindir:"*) return 0 ;; esac
  local shell=${SHELL:-} rc line
  shell=${shell##*/}
  case $shell in
    zsh) rc=${ZDOTDIR:-$HOME}/.zshrc ;;
    bash) if [[ $(uname -s) == Darwin ]]; then rc=$HOME/.bash_profile; else rc=$HOME/.bashrc; fi ;;
    fish) rc=${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/freebubbles.fish ;;
    *) rc=$HOME/.profile ;;
  esac
  if [[ $shell == fish ]]; then
    line="fish_add_path -g \"$bindir\""
  else
    line="export PATH=\"$bindir:\$PATH\""
  fi
  if [[ -f $rc ]] && grep -qxF -- "$line" "$rc"; then
    say "Open a new terminal to use freebubbles."
    return 0
  fi
  [[ ! -e $rc || -f $rc ]] || die "$rc is not a regular file. Add $bindir to PATH yourself."
  mkdir -p -- "$(dirname -- "$rc")"
  printf '\n# freebubbles\n%s\n' "$line" >> "$rc"
  say "Added $bindir to PATH in $rc. Open a new terminal to use freebubbles."
}

next_step() {
  local command=freebubbles
  [[ $(command -v freebubbles 2>/dev/null) == "$link" ]] || printf -v command '%q' "$link"
  say "Installed freebubbles $1."
  if [[ $(uname -s) != Linux ]]; then
    say "Next: $command mac-code"
    return 0
  fi
  "$link" setup </dev/null >&2 || say "Next: $command setup --json"
}

main() {
  local mode=install branch=main
  if [[ ${1:-} == mac-code ]]; then
    [[ $# == 1 || ( $# == 3 && $2 == --branch && -n $3 ) ]] || { usage >&2; exit 2; }
    mac_code "${3:-main}"
    return
  fi
  case $# in
    0) ;;
    1) case $1 in
         --update) mode=update ;;
         --check-update) mode=check ;;
         --uninstall) mode=uninstall ;;
         --help|-h) usage; return 0 ;;
         *) usage >&2; exit 2 ;;
       esac ;;
    2) [[ $1 == --branch ]] || { usage >&2; exit 2; }
       branch=$2 ;;
    *) usage >&2; exit 2 ;;
  esac

  [[ -n ${HOME:-} && -d $HOME ]] || die 'HOME must be an existing directory.'
  export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1
  export npm_config_update_notifier=false
  unset GH_HOST

  cli=$HOME/.freebubbles/cli
  bindir=$HOME/.local/bin
  node_home=$HOME/.freebubbles/node
  stage='' download='' locked='' node_stage=''
  local link=$bindir/freebubbles target=$cli/current/bin/freebubbles installed sha
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  [[ ! -L $cli && ! -L $cli/releases ]] || die "The CLI and releases directories must not be symlinks."
  [[ ! -e $cli || -d $cli ]] || die "$cli exists and is not a directory."
  if [[ -e $cli/current || -L $cli/current ]]; then
    [[ -L $cli/current && $(readlink -- "$cli/current") =~ ^releases/[0-9a-f]{40}\.[A-Za-z0-9]+$ ]] ||
      die "$cli/current exists and is not a freebubbles link."
  fi
  if [[ $mode == install || $mode == uninstall ]]; then
    check_owned "$link" "$target"
  fi
  if [[ $mode != uninstall ]] && ! command -v curl >/dev/null 2>&1 && ! command -v gh >/dev/null 2>&1; then
    die 'Install curl, then run this again.'
  fi
  lock
  installed=$(installed_commit)
  if [[ $mode != install && -z $installed ]]; then
    die "freebubbles is not installed in $cli. Run the installer first."
  fi
  if [[ $mode == uninstall ]]; then
    local units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
    [[ ! -e $units/freebubbles-update.timer ]] || "$link" update --no-auto >/dev/null ||
      die 'Could not remove the update timer. Run freebubbles update --no-auto, then retry.'
    [[ ! -e $units/freebubbles.service ]] || "$link" service uninstall >/dev/null ||
      die 'Could not remove the background service. Run freebubbles service uninstall, then retry.'
    rm -f -- "$link" "$cli/current"
    rm -rf -- "$node_home"
    prune '' ''
    say 'Removed the freebubbles CLI and its background service. Kept the engine, user data and PATH.'
    say 'Your agent may still list the freebubbles MCP server. Remove it there too.'
    return 0
  fi
  if [[ $mode != install && -f $cli/current/.freebubbles-branch ]]; then
    branch=$(<"$cli/current/.freebubbles-branch")
  fi
  [[ -n $branch && $branch != *[[:space:]]* ]] || die 'Invalid branch name.'
  command -v tar >/dev/null 2>&1 || die 'Install tar, then retry.'
  ensure_node usable
  gh=false
  if use_gh; then
    gh=true
  elif ! command -v curl >/dev/null 2>&1; then
    die "Install curl or sign in with the GitHub CLI (gh) to download freebubbles."
  fi

  sha=$(remote_commit)
  if [[ $mode == check && $sha == "$installed" ]]; then
    say "freebubbles is up to date (${sha:0:12})."
    exit 10
  fi

  ensure_node pinned
  say "Downloading freebubbles ${sha:0:12} from github.com/$repo"
  stage=$(mktemp -d -- "$cli/releases/$sha.XXXXXXXX")
  download=$(mktemp -- "$cli/.download.XXXXXXXX")
  github "repos/$repo/tarball/$sha" application/vnd.github+json > "$download"
  tar -xzf "$download" -C "$stage" --strip-components=1 ||
    die 'The downloaded archive is not a valid tarball.'
  [[ -f $stage/package.json && -f $stage/package-lock.json && -f $stage/bin/freebubbles && -f $stage/install.sh ]] ||
    die 'The downloaded archive is not a freebubbles release.'
  chmod 755 "$stage/bin/freebubbles"

  say 'Installing dependencies'
  (cd -- "$stage" && npm ci --ignore-scripts --no-audit --no-fund >&2) ||
    die 'npm ci failed. The installed CLI was not changed.'
  "$stage/bin/freebubbles" --help >/dev/null ||
    die 'The downloaded CLI does not start. The installed CLI was not changed.'

  printf '%s\n' "$sha" > "$stage/.freebubbles-commit"
  printf '%s\n' "$branch" > "$stage/.freebubbles-branch"
  local engine=${FREEBUBBLES_ENGINE:-$HOME/.freebubbles/engine}
  if [[ $mode != install && $(uname -s) == Linux && -f $engine/OpenBubbles/.archive-sha256 ]]; then
    say 'Updating the live engine'
    bash "$stage/engine/build.sh" "$engine" >&2 ||
      die 'Engine update failed. The installed CLI was not changed.'
  fi

  local previous='' name=${stage##*/}
  [[ ! -L $cli/current ]] || previous=$(basename -- "$(readlink -- "$cli/current")")
  stage=''
  swap_link "releases/$name" "$cli/current"
  prune "$name" "$previous"

  if [[ $mode == install ]]; then
    mkdir -p -- "$bindir"
    check_owned "$link" "$target"
    [[ -L $link ]] || ln -s -- "$target" "$link"
    path_line
    next_step "${sha:0:12}"
  else
    say "Updated freebubbles to ${sha:0:12}."
  fi
}

main "$@" </dev/null
