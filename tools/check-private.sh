#!/usr/bin/env bash
# For maintainers: stop if anything private is about to be published.
set -euo pipefail
cd "$(dirname "$0")/.."
words=('(^|[^0-9.])10\.[0-9]+\.[0-9]+\.[0-9]+' '(^|[^0-9.])192\.168\.[0-9]+\.[0-9]+' 'BEGIN [A-Z ]*PRIVATE KEY' 'AIza[0-9A-Za-z_-]{30}' 'gh[pousr]_[A-Za-z0-9]{30}' 'github_pat_[A-Za-z0-9]' '/home/[a-z]+/' '@gmail\.com')
[ ! -f tools/private-words.txt ] || while IFS= read -r w; do [ -z "$w" ] || words+=("$w"); done < tools/private-words.txt
bad=0
for w in "${words[@]}"; do
  if hits=$(grep -rnIE --exclude-dir=.git --exclude-dir=node_modules --exclude=private-words.txt --exclude=check-private.sh -e "$w" . | grep -vE 'you@gmail\.com|10\.1\.2\.3'); then
    echo "Private detail matching /$w/:"; cut -c1-170 <<<"$hits" | head -10; bad=1
  fi
done
extra=$(find . -path ./.git -prune -o -type f \( -name '*.db' -o -name '*.sqlite*' -o -name '*.key' -o -name '.env' -o -name 'setup-code' -o -name 'initial_admin.txt' -o -name 'treeline_licence.py' -o -name '*.lic' \) -print)
[ -z "$extra" ] || { echo "Files that must not be published:"; echo "$extra"; bad=1; }
[ "$bad" = 0 ] && echo "OK: nothing private found."
exit "$bad"
