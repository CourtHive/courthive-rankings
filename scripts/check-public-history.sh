#!/usr/bin/env sh
# check-public-history.sh — refuse to push history that predates this public repository.
#
# This repository was published on 2026-12-19 as a single new root commit. The history before it lives in
# a private archive and names hosts and organisations that must not be published. A branch built on that
# old history shares no commit with this one, and GitHub would accept it under a new branch name. So every
# pushed commit must descend from the public root.
#
# Called by .husky/pre-push with the hook's own arguments (remote name, remote URL) and its stdin
# (`<local ref> <local sha> <remote ref> <remote sha>` per line). Exits non-zero to block the push.
#
# Pushes to the private archive (a URL ending in `-archive` or `-archive.git`) are not checked: that is
# where old history belongs. PUBLIC_HISTORY_ROOT overrides the root, for this script's own tests.

PUBLIC_ROOT="${PUBLIC_HISTORY_ROOT:-f4b51498455581bad13d3ea41453bfcc988353bc}"
REMOTE_URL="${2:-}"

case "$REMOTE_URL" in
  *-archive | *-archive.git | *-archive/) exit 0 ;;
esac

if ! git cat-file -e "${PUBLIC_ROOT}^{commit}" 2>/dev/null; then
  echo "✗ pre-push: this clone does not contain the public root commit ${PUBLIC_ROOT}."
  echo "  It was not cloned from the public repository, so its history cannot be pushed here."
  exit 1
fi

status=0
while read -r local_ref local_sha remote_ref remote_sha; do
  [ -z "$local_sha" ] && continue
  # A branch deletion pushes an all-zero local sha: nothing is published.
  case "$local_sha" in *[!0]*) ;; *) continue ;; esac
  if ! git merge-base --is-ancestor "$PUBLIC_ROOT" "$local_sha" 2>/dev/null; then
    echo "✗ pre-push: ${local_ref} (${local_sha}) is not built on this repository's public history."
    echo "  It carries history from before the public release. Push it to the private archive instead"
    echo "  (git push archive ${local_ref}), or rebuild the change on origin/dev."
    status=1
  fi
done

exit $status
