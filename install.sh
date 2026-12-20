#!/usr/bin/env bash
set -euo pipefail
umask 077

readonly repo=whyyagswhy/freebubbles
readonly api=https://api.github.com

die() {
  printf 'freebubbles install: %s\n' "$*" >&2
  exit 1
}

say() {
  printf '%s\n' "$*" >&2
}

usage() {
  cat <<'EOF'
Usage: install.sh [--branch NAME | --update | --check-update | --uninstall | --help]

  (no option)      Install the freebubbles CLI from GitHub main.
  --branch NAME    Install and track another branch instead of main.
  --update         Refresh the installed CLI from its tracked branch.
                   On Linux, also update an installed live engine.
  --check-update   Like --update, but exit 10 without changes when the branch
                   has not moved since the installed release.
  --uninstall      Remove the CLI. Keep the engine, user data and PATH.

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

check_node() {
  command -v node >/dev/null 2>&1 || die 'Install Node.js 24.13 or newer, then retry.'
  command -v npm >/dev/null 2>&1 || die 'Install npm (it ships with Node.js), then retry.'
  node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 24 || (a === 24 && b >= 13) ? 0 : 1)' ||
    die "Node.js $(node -p process.versions.node) is too old. Install Node.js 24.13 or newer."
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
  if ! node -e 'require("node:fs").symlinkSync(process.argv[1], process.argv[2])' "$$" "$held" 2>/dev/null; then
    pid=$(readlink -- "$held" 2>/dev/null || true)
    if [[ $pid =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
      die "Another freebubbles install is running (pid $pid)."
    fi
    die "$held exists but no running install owns it. If no install is running, remove it and retry."
  fi
  locked=$held
}

cleanup() {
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

main() {
  local mode=install branch=main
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
  stage='' download='' locked=''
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
  check_node
  lock
  installed=$(installed_commit)
  if [[ $mode != install && -z $installed ]]; then
    die "freebubbles is not installed in $cli. Run the installer first."
  fi
  if [[ $mode == uninstall ]]; then
    local units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
    [[ ! -e $units/freebubbles-update.timer ]] || die "Run 'freebubbles update --no-auto' first."
    [[ ! -e $units/freebubbles.service ]] || die "Run 'freebubbles service uninstall' first."
    rm -f -- "$link" "$cli/current"
    prune '' ''
    say 'Removed the freebubbles CLI. Kept the engine, user data and PATH.'
    return 0
  fi
  if [[ $mode != install && -f $cli/current/.freebubbles-branch ]]; then
    branch=$(<"$cli/current/.freebubbles-branch")
  fi
  [[ -n $branch && $branch != *[[:space:]]* ]] || die 'Invalid branch name.'
  command -v tar >/dev/null 2>&1 || die 'Install tar, then retry.'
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
  swap_link "releases/$name" "$cli/current"
  stage=''
  prune "$name" "$previous"

  if [[ $mode == install ]]; then
    mkdir -p -- "$bindir"
    check_owned "$link" "$target"
    [[ -L $link ]] || ln -s -- "$target" "$link"
    path_line
    say "Installed freebubbles ${sha:0:12}. Try: freebubbles demo"
  else
    say "Updated freebubbles to ${sha:0:12}."
  fi
}

main "$@" </dev/null
