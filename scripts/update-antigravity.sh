#!/usr/bin/env bash
set -euo pipefail

target=/usr/local/bin/agy
manifest=https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json
reviewed=${1:-}

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

[[ $# -le 1 ]] || fail "Usage: $0 [reviewed-version]"
[[ $(uname -sm) == 'Linux x86_64' ]] || fail "This updater is for the Batty2 Linux x86_64 VPS."
[[ ! -L "$target" && $(stat -c '%u:%g' "$target") == 0:0 ]] ||
  fail "$target is not the root-owned standalone installation."

fetch() {
  curl --proto '=https' --fail --silent --show-error "$@"
}

if [[ -n "$reviewed" ]]; then
  cache=${XDG_CACHE_HOME:-"$HOME/.cache"}
  mkdir -p -- "$cache"
  exec {update_lock}>"$cache/batty2-agy-update.lock"
  flock --exclusive "$update_lock"
fi

current=$("$target" --version)
release=$(fetch "$manifest")
latest=$(jq -er '.version | select(test("^[0-9]+\\.[0-9]+\\.[0-9]+$"))' <<<"$release")
printf 'Installed: %s\nGoogle stable: %s\n' "$current" "$latest"
[[ -n "$reviewed" ]] || exit 0
[[ "$latest" == "$reviewed" ]] || fail "The stable channel no longer offers the reviewed version."
[[ "$latest" != "$current" ]] || exit 0
[[ $(printf '%s\n' "$current" "$latest" | sort -V | tail -n 1) == "$latest" ]] ||
  fail "Refusing to downgrade the installed CLI."

url=$(jq -er '.url' <<<"$release")
sha512=$(jq -er '.sha512 | select(test("^[0-9a-f]{128}$"))' <<<"$release")
[[ "$url" == "https://storage.googleapis.com/antigravity-public/antigravity-cli/${latest}-"*"/linux-x64/cli_linux_x64.tar.gz" ]] ||
  fail "Unexpected artifact URL in Google's stable manifest."

work=$(mktemp -d)
trap 'rm -r -- "$work"' EXIT
fetch --output "$work/agy.tar.gz" "$url"
printf '%s  %s\n' "$sha512" "$work/agy.tar.gz" | sha512sum --check
tar -xOzf "$work/agy.tar.gz" antigravity > "$work/agy"
chmod 0755 "$work/agy"
[[ $("$work/agy" --version) == "$latest" ]] || fail "Staged executable does not match the manifest."

sudo -n bash -eu -c '
  pending=$(mktemp /usr/local/bin/.agy.XXXXXXXXXX)
  trap '\''[[ ! -e "$pending" ]] || rm -- "$pending"'\'' EXIT
  install -m 0755 "$1" "$pending"
  mv -fT -- "$pending" "$2"
' bash "$work/agy" "$target"
cmp "$work/agy" "$target"
[[ $("$target" --version) == "$latest" ]] || fail "Installed executable does not match the manifest."
printf 'Installed Google Antigravity CLI %s\n' "$latest"
