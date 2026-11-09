#!/bin/sh

set -eu

if [ "$#" -ne 1 ]; then
  printf 'Usage: %s <slug>\n' "$0" >&2
  exit 2
fi

slug=$1
case "$slug" in
  ''|[!abcdefghijklmnopqrstuvwxyz0123456789]*|*[!abcdefghijklmnopqrstuvwxyz0123456789-]*|*-|*--*)
    printf 'Invalid chore slug: use lowercase letters, numbers, and internal hyphens.\n' >&2
    exit 2
    ;;
esac
if [ "${#slug}" -gt 64 ]; then
  printf 'Invalid chore slug: maximum length is 64 characters.\n' >&2
  exit 2
fi

script_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
if [ -n "${QA_DASHBOARD_ROOT:-}" ]; then
  repo_dir=$(CDPATH= cd "$QA_DASHBOARD_ROOT" && pwd)
else
  repo_dir=$(dirname "$script_dir")
fi
wip_dir="$repo_dir/chores/wip"
skeleton="$repo_dir/chores/chore-skeleton.yaml"
destination="$wip_dir/$slug"

if [ ! -d "$wip_dir" ] || [ ! -f "$skeleton" ]; then
  printf 'Chore setup files are missing from the repository.\n' >&2
  exit 1
fi

if [ -e "$destination" ] || [ -L "$destination" ]; then
  printf 'Chore already exists: %s\n' "$destination" >&2
  exit 1
fi

created_at=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
stage=$(mktemp -d "$wip_dir/.chore.XXXXXX")
cleanup() {
  if [ -n "${stage:-}" ] && { [ -e "$stage" ] || [ -L "$stage" ]; }; then
    rm -rf "$stage"
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

script_dir=$(cd "$(dirname "$0")" && pwd)
node "$script_dir/stamp-chore-created-at.mjs" "$skeleton" "$stage/chore.yaml" "$created_at"
if ! mv -n "$stage" "$destination"; then
  printf 'Could not create chore folder: %s\n' "$destination" >&2
  exit 1
fi
if [ -e "$stage" ] || [ -L "$stage" ]; then
  printf 'Chore already exists: %s\n' "$destination" >&2
  exit 1
fi
stage=
trap - EXIT HUP INT TERM
printf '%s\n' "$destination"
