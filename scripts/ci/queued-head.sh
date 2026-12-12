#!/usr/bin/env bash
# Only the single integration PR is queued for main. Read its exact commit
# from the candidate object. An updated branch cannot change a queued rerun.
set -euo pipefail
candidate="${1:?candidate SHA}"
base="${2:?queue base SHA}"
[[ "$candidate" =~ ^[0-9a-f]{40}$ && "$base" =~ ^[0-9a-f]{40}$ ]]
parents="$(git --no-replace-objects show -s --format=%P "$candidate")"
read -r first second other <<<"$parents"
if [[ "$first" != "$base" || ! "$second" =~ ^[0-9a-f]{40}$ || -n "$other" ]]; then
  echo "Expected one integration merge on top of the queue base" >&2
  exit 2
fi
printf '%s\n' "$second"
