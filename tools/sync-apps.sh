#!/usr/bin/env bash
# For maintainers: refresh apps/ from the apps' own source folders, then check nothing private came along.
#   tools/sync-apps.sh <folder holding TaskTracker, CookTracker, musictracker and Helpdesk>
# Only the files listed here are copied, so new files in a source folder are never published by accident.
# Put extra words that must never be published, one regular expression per line, in tools/private-words.txt (git ignores it).
set -euo pipefail
SRC=${1:?usage: tools/sync-apps.sh <source folder>}
cd "$(dirname "$0")/.."
command -v rsync >/dev/null || { echo "rsync is needed"; exit 1; }
copy() { # app, source folder, then rsync includes
  local app=$1 from=$SRC/$2 inc=(); shift 2
  [ -d "$from" ] || { echo "missing: $from"; exit 1; }
  for p in "$@"; do inc+=(--include="$p"); done
  mkdir -p "apps/$app"
  rsync -rt --delete --exclude=__pycache__ --exclude='*.pyc' --include=/README.md "${inc[@]}" --exclude='*' --filter='P /README.md' "$from/" "apps/$app.new/"
  rm -f "apps/$app.new/README.md"                         # the public READMEs are written here, not copied
  [ ! -f "apps/$app/README.md" ] || cp -p "apps/$app/README.md" "apps/$app.new/"
  rm -rf "apps/$app"; mv "apps/$app.new" "apps/$app"
}
copy tasktracker TaskTracker /{server,db,github,templates,trash,rules,extras,mailer}.js /package.json '/public/***'
copy cooktracker CookTracker '/cooktracker/***' '/static/***' /deploy/ /deploy/cooktracker-backup.py
copy nasify musictracker /{auth,charts,lyrics,server,users,videos}.js /package.json /package-lock.json '/public/***'
copy helpdesk Helpdesk '/helpdesk/***' /requirements.txt

# Neutral defaults in place of the author's own servers.
sed -i 's#"http://[0-9.]*:11434"#os.environ.get("HELPDESK_OLLAMA_URL", "http://127.0.0.1:11434")#; s#^import json$#import json\nimport os#; s#"ollama_model": "\([^"]*\)"#"ollama_model": os.environ.get("HELPDESK_OLLAMA_MODEL", "\1")#' apps/helpdesk/helpdesk/db.py
sed -i 's#"HELPDESK_BIND", "[0-9.]*"#"HELPDESK_BIND", "127.0.0.1"#' apps/helpdesk/helpdesk/__main__.py
sed -i 's#(default http://[0-9.]*:11434)#(default http://127.0.0.1:11434)#' apps/helpdesk/helpdesk/ollama.py
sed -i 's# (licensing/treeline_licence.py)##' apps/helpdesk/helpdesk/licence.py
sed -i 's#placeholder="10\.[0-9.]*"#placeholder="192.0.2.20"#g; s#placeholder="http://10\.[0-9.]*:#placeholder="http://192.0.2.10:#g' apps/helpdesk/helpdesk/static/app.js
sed -i 's#(e.g. http://10\.[0-9.]*/music/)#(e.g. https://example.com/music/)#' apps/nasify/public/app.js
sed -i 's#"license": "UNLICENSED"#"license": "PolyForm-Noncommercial-1.0.0"#; s#Spotify-style web player for the music library on the NAS#Web player for the music library on your own server or NAS#' apps/nasify/package.json
sed -i 's#"/mnt/nas/[^"]*"#"/var/lib/cooktracker/cookbooks"#' apps/cooktracker/cooktracker/library.py
sed -i 's#"SHOPTRACKER_PROJECT", "[^"]*"#"SHOPTRACKER_PROJECT", ""#' apps/cooktracker/cooktracker/shoptracker.py

exec tools/check-private.sh
