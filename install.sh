#!/usr/bin/env bash
# Treeline self-hosted apps: pick the apps you want, check the server, install them.
#
#   sudo ./install.sh                     choose from a menu
#   ./install.sh check [app ...]          only check this server, change nothing
#   ./install.sh help                     everything else
#
# https://github.com/treelinesoftware/treeline-selfhosted
set -euo pipefail

REPO=treelinesoftware/treeline-selfhosted
NODE_LINE=24                       # Node.js release line used when the server's own is too old
NODE_DIR=/opt/treeline/node
CONF=/etc/treeline                 # one settings file per installed app
BACKUPS=/var/backups/treeline
ALL_APPS=(tasktracker cooktracker nasify helpdesk timetracker webmonitor)

declare -A NAME=( [tasktracker]="TaskTracker" [cooktracker]="CookTracker" [nasify]="Nasify" [helpdesk]="AI Helpdesk" [timetracker]="Time Tracker" [webmonitor]="WebMonitor" )
declare -A ABOUT=(
  [tasktracker]="Projects and tasks for teams"
  [cooktracker]="Recipes, menu plans and shopping lists"
  [nasify]="Web music player for your own music files"
  [helpdesk]="IT helpdesk with a local AI assistant (needs Ollama)"
  [timetracker]="See where computer time goes (Rocky/Alma/RHEL/Fedora)"
  [webmonitor]="Network and server monitoring dashboard" )
declare -A PORT=( [tasktracker]=3400 [cooktracker]=8090 [nasify]=3200 [helpdesk]=8443 [timetracker]=80 [webmonitor]=443 )

ACTION=install YES=0 LISTEN="" PURGE=0 APPS=()

# ---------------------------------------------------------------- talking to the user
if [ -t 1 ]; then B=$'\e[1m' G=$'\e[32m' Y=$'\e[33m' R=$'\e[31m' N=$'\e[0m'; else B="" G="" Y="" R="" N=""; fi
say()  { printf '%s\n' "$*"; }
title() { printf '\n%s%s%s\n' "$B" "$*" "$N"; }
ok()   { printf '  %sok%s       %s\n' "$G" "$N" "$*"; }
need() { printf '  %smissing%s  %s\n' "$Y" "$N" "$*"; }
note() { printf '  %snote%s     %s\n' "$Y" "$N" "$*"; }
bad()  { printf '  %sproblem%s  %s\n' "$R" "$N" "$*"; }
die()  { printf '%sError:%s %s\n' "$R" "$N" "$*" >&2; exit 1; }

# Questions go to the terminal itself, so they also work when the script is piped into bash.
TTY=0; if { : >/dev/tty; } 2>/dev/null; then TTY=1; fi
ask() { # variable, question, default
  local __v
  if [ "$YES" = 1 ]; then printf -v "$1" '%s' "$3"; return; fi
  [ "$TTY" = 1 ] || die "No terminal to ask questions on. Add --yes and name the apps, for example: install.sh --yes tasktracker"
  read -rp "$2${3:+ [$3]}: " __v </dev/tty || die "Cancelled."
  printf -v "$1" '%s' "${__v:-$3}"
}
confirm() { # question, default y|n
  local a; ask a "$1 (y/n)" "$2"; [[ $a =~ ^[Yy] ]]
}

usage() {
  cat <<EOF
${B}Treeline self-hosted apps${N}

  sudo ./install.sh                        pick apps from a menu, check the server, install
  sudo ./install.sh install nasify ...     install these apps
       ./install.sh check [app ...]        check the server only; changes nothing
       ./install.sh list                   what each app is
  sudo ./install.sh status                 what is installed and running
  sudo ./install.sh update [app ...]       back up, then update installed apps
  sudo ./install.sh uninstall app ...      remove apps, keep their data (--purge deletes the data too)

Options
  --yes              don't ask; use the defaults and install missing software
  --listen network   other computers can open the apps (default)
  --listen local     only this server can, for use behind your own web server

Apps: ${ALL_APPS[*]}

Answers can be set in the environment: MUSIC_DIR, COOKBOOKS_DIR, OLLAMA_URL, OLLAMA_MODEL,
and <APP>_PORT (for example NASIFY_PORT=3300).
EOF
}

# ---------------------------------------------------------------- this server
OS_NAME="unknown system" FAMILY="" EL="" CPU=""
detect() {
  [ "$(uname -s)" = Linux ] || die "These apps install on a Linux server."
  local ID="" ID_LIKE="" VERSION_ID="" PRETTY_NAME=""
  # shellcheck disable=SC1091
  . /etc/os-release
  OS_NAME=${PRETTY_NAME:-$ID}
  case " $ID $ID_LIKE " in
    *" debian "*|*" ubuntu "*) FAMILY=debian ;;
    *" fedora "*|*" rhel "*|*" centos "*) FAMILY=rhel; [ "$ID" = fedora ] || EL=${VERSION_ID%%.*} ;;
  esac
  case "$(uname -m)" in x86_64) CPU=x64 ;; aarch64) CPU=arm64 ;; esac
}
has() { command -v "$1" >/dev/null 2>&1; }
pkg_command() { if [ "$FAMILY" = debian ]; then echo "apt-get install -y $*"; else echo "dnf install -y $*"; fi; }
pkg_install() {
  if [ "$FAMILY" = debian ]; then
    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@" >/dev/null
  else
    dnf install -y -q "$@" >/dev/null
  fi
}
selinux_on() { has getenforce && [ "$(getenforce)" != Disabled ]; }
relabel() { if has restorecon; then restorecon -R "$@" 2>/dev/null || true; fi; }
server_ip() {
  local ip
  ip=$(hostname -I 2>/dev/null | awk '{print $1}') || true
  [ -n "$ip" ] || ip=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p') || true
  echo "${ip:-127.0.0.1}"
}
port_busy() {
  if has ss; then [ -n "$(ss -Hltn "sport = :$1" 2>/dev/null)" ]; else (: <>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; fi
}
setting() { sed -n "s/^$2=//p" "$CONF/$1.env" 2>/dev/null | head -1 || true; }
port_of() {
  local v="${1^^}_PORT" saved
  saved=$(setting "$1" PORT)
  if [ -n "$saved" ]; then echo "$saved"
  elif [ -n "${!v:-}" ]; then echo "${!v}"
  elif [ "$1" = webmonitor ] && [ -z "$EL" ]; then echo 9443
  else echo "${PORT[$1]}"; fi
}
code_dir() { case $1 in timetracker) echo /var/www/html/timetracker ;; webmonitor) if [ -n "$EL" ]; then echo /var/www/html/webmonitor; else echo /opt/webmonitor; fi ;; *) echo "/opt/$1" ;; esac; }
configured() { [ -f "$CONF/$1.env" ]; }                        # its settings are here (also after an uninstall that kept the data)
installed() { configured "$1" && [ -d "$(code_dir "$1")" ]; }
foreign() { # installed by hand or by another script: never overwrite that
  ! configured "$1" && { [ -e "$(code_dir "$1")" ] || [ -e "/etc/systemd/system/$1.service" ]; }
}
local_only() { [ "$(setting "$1" HOST)$(setting "$1" HELPDESK_BIND)" = 127.0.0.1 ]; }

node_ok() { # the version TaskTracker needs also suits Nasify
  "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' 2>/dev/null
}
find_node() {
  local n
  # A Node.js in someone's home folder can't be used by a service, so only system-wide ones count.
  for n in "$NODE_DIR/bin/node" /usr/bin/node /usr/local/bin/node; do
    [ -x "$n" ] && [ -x "${n%node}npm" ] && node_ok "$n" && { echo "$n"; return 0; }
  done
  return 1
}
find_python() {
  local p
  for p in /usr/bin/python3.1{4,3,2,1,0} /usr/bin/python3; do
    [ -x "$p" ] && "$p" -c 'import sys, ensurepip, venv; sys.exit(sys.version_info < (3, 10))' 2>/dev/null && { echo "$p"; return 0; }
  done
  return 1
}
compose() { if docker compose version >/dev/null 2>&1; then docker compose "$@"; else docker-compose "$@"; fi; }
compose_ok() { docker compose version >/dev/null 2>&1 || docker-compose version 2>/dev/null | grep -E 'v?2\.' >/dev/null; }

# ---------------------------------------------------------------- requirement check
PKGS=() OPT_PKGS=() WANT_NODE=0 WANT_DOCKER=0 WANT_OLLAMA=0 BLOCKED=()
add_pkg() { local p; for p in "$@"; do case " ${PKGS[*]-} " in *" $p "*) ;; *) PKGS+=("$p") ;; esac; done; }
opt_pkg() { local p; for p in "$@"; do case " ${OPT_PKGS[*]-} " in *" $p "*) ;; *) OPT_PKGS+=("$p") ;; esac; done; }
block() { bad "$2"; case " ${BLOCKED[*]-} " in *" $1 "*) ;; *) BLOCKED+=("$1") ;; esac; }
tool() { # command, debian package, rhel package, what for
  if has "$1"; then ok "$4 ($1)"; else need "$4 ($1)"; if [ "$FAMILY" = debian ]; then add_pkg "$2"; else add_pkg "$3"; fi; fi
}
opt_tool() {
  if has "$1"; then ok "$4 ($1)"; else note "optional: $1, for $4"; if [ "$FAMILY" = debian ]; then opt_pkg "$2"; else opt_pkg "$3"; fi; fi
}
check_node() {
  local n
  if n=$(find_node); then ok "Node.js $("$n" -v)"
  elif [ -z "$CPU" ]; then block "$1" "no Node.js download for this processor ($(uname -m)); install Node.js 22.13 or newer yourself"
  else need "Node.js 22.13 or newer"; WANT_NODE=1; fi
}
check_python() {
  local p
  if p=$(find_python); then ok "$("$p" --version) with venv"
  else
    need "Python 3.10 or newer, with venv"
    if [ "$FAMILY" = debian ]; then add_pkg python3 python3-venv
    elif [ -n "$EL" ] && [ "$EL" -le 9 ]; then add_pkg python3.12
    else add_pkg python3 python3-pip; fi
  fi
}
memory_mb() { awk '/^MemTotal/{print int($2/1024)}' /proc/meminfo; }
check_server() {
  title "This server: $OS_NAME"
  if [ -z "$FAMILY" ]; then bad "this installer knows Rocky, Alma, RHEL, Fedora, Debian and Ubuntu"; die "Unsupported system."; fi
  if [ -d /run/systemd/system ]; then ok "systemd"; else bad "systemd isn't running here"; die "The apps run as systemd services."; fi
  local mem disk
  mem=$(memory_mb); disk=$(df -Pm /var | awk 'NR==2{print $4}')
  if [ "$mem" -lt 900 ]; then note "only $mem MB of memory; 1 GB or more is better"; else ok "memory: $mem MB"; fi
  if [ "$disk" -lt 2048 ]; then note "only $disk MB free on /var; 2 GB or more is better"; else ok "free disk space: $((disk/1024)) GB"; fi
  tool curl curl curl "downloads"
  tool tar tar tar "unpacking"
}
check_app() {
  local a=$1 p; p=$(port_of "$a")
  title "${NAME[$a]}"
  if foreign "$a"; then block "$a" "already on this server, but not from this installer; it will be left alone"; return 0; fi
  if installed "$a"; then ok "installed already; installing again updates it and keeps your data"; fi
  case $a in
    tasktracker|nasify) check_node "$a" ;;
    cooktracker|helpdesk) check_python ;;
  esac
  case $a in
    cooktracker) opt_tool pdftotext poppler-utils poppler-utils "reading PDF cookbooks" ;;
    nasify) opt_tool ffmpeg ffmpeg ffmpeg-free "WMA, APE and AIFF files, and videos" ;;
    helpdesk)
      tool openssl openssl openssl "HTTPS certificate"
      opt_tool ping iputils-ping iputils "network tests"; opt_tool traceroute traceroute traceroute "network tests"
      if [ -n "${OLLAMA_URL:-}" ]; then
        if curl -fsS -m 5 "$OLLAMA_URL/api/tags" >/dev/null 2>&1; then ok "Ollama at $OLLAMA_URL"; else note "Ollama does not answer at $OLLAMA_URL yet"; fi
      elif has ollama; then ok "Ollama on this server"
      elif ! configured helpdesk; then note "Ollama (runs the AI) is not on this server; install it here or use one on another computer"; WANT_OLLAMA=1; fi ;;
    timetracker)
      if [ "$FAMILY" != rhel ]; then block "$a" "runs on Rocky, Alma, RHEL or Fedora only"; return 0; fi
      tool httpd - httpd "web server"; tool htpasswd - httpd-tools "dashboard login"
      if [ -x /usr/libexec/mariadbd ] || [ -x /usr/libexec/mysqld ]; then ok "database (MariaDB)"; else need "database (MariaDB)"; add_pkg mariadb-server; fi
      tool mysql - mariadb "database client"
      tool php - php-cli "PHP"; tool openssl - openssl "password generator"
      if has php && php -m | grep -i pdo_mysql >/dev/null; then ok "PHP database support"; else need "PHP database support"; add_pkg php-mysqlnd; fi
      if [ -d /etc/php-fpm.d ]; then ok "PHP for the web server"; else need "PHP for the web server"; add_pkg php php-fpm; fi
      tool restorecon - policycoreutils "security labels" ;;
    webmonitor)
      if [ -n "$EL" ]; then
        if [ "$EL" -lt 9 ]; then block "$a" "needs Rocky, Alma or RHEL 9 or 10 (or use its Docker setup)"; return 0; fi
        ok "its own installer adds Apache, PHP, MariaDB and nmap"
        tool openssl openssl openssl "HTTPS certificate"
      else
        tool openssl openssl openssl "password generator"
        if has docker && compose_ok; then ok "Docker with Compose"; else need "Docker with Compose"; WANT_DOCKER=1; fi
      fi
      [ "$(memory_mb)" -ge 1800 ] || note "2 GB of memory or more is recommended" ;;
  esac
  if ! installed "$a"; then
    if [ "$a" = timetracker ] || { [ "$a" = webmonitor ] && [ -n "$EL" ]; }; then
      if port_busy "$p" && ! systemctl -q is-active httpd; then block "$a" "port $p is used by something other than Apache"; else ok "port $p (Apache)"; fi
    elif port_busy "$p"; then block "$a" "port $p is in use; choose another, for example: sudo ${a^^}_PORT=$((p+100)) ./install.sh"
    else ok "port $p is free"; fi
  fi
}

# ---------------------------------------------------------------- missing software
install_node() {
  local base=https://nodejs.org/dist/latest-v$NODE_LINE.x tmp file
  has xz || pkg_install "$(if [ "$FAMILY" = debian ]; then echo xz-utils; else echo xz; fi)"
  tmp=$(mktemp -d)
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/sums"
  file=$(grep -oE "node-v[0-9.]+-linux-$CPU\.tar\.xz" "$tmp/sums" | head -1)
  [ -n "$file" ] || die "Could not find a Node.js download for this server."
  say "  Downloading ${file%.tar.xz} from nodejs.org"
  curl -fsSL "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep " $file\$" sums | sha256sum -c --quiet) || die "The Node.js download did not match its checksum."
  rm -rf "${NODE_DIR:?}.new"; mkdir -p "$NODE_DIR.new"
  tar xJf "$tmp/$file" -C "$NODE_DIR.new" --strip-components=1 --no-same-owner
  rm -rf "${NODE_DIR:?}"; mv "$NODE_DIR.new" "$NODE_DIR"
  rm -rf "${tmp:?}"
  relabel "$NODE_DIR"
  say "  Node.js $("$NODE_DIR/bin/node" -v) is in $NODE_DIR (only these apps use it)"
}
install_docker() {
  if [ "$FAMILY" = debian ]; then
    apt-get update -qq
    local c
    for c in docker-compose-v2 docker-compose-plugin docker-compose; do
      if apt-cache policy "$c" | grep -E 'Candidate: [^(]*[0-9]' >/dev/null; then pkg_install docker.io "$c"; break; fi
    done
  else dnf install -y -q moby-engine docker-compose >/dev/null; fi
  systemctl enable --now docker >/dev/null 2>&1 || true
  compose_ok || die "This system's packages have no Docker Compose 2. Install Docker from https://docs.docker.com/engine/install/ and run this again."
}
missing_software() { # after the checks: say what is missing, then install it or stop
  local cmd="" p
  if [ "${#PKGS[@]}" -gt 0 ] || [ "$WANT_NODE" = 1 ] || [ "$WANT_DOCKER" = 1 ]; then
    title "Software to install first"
    if [ "${#PKGS[@]}" -gt 0 ]; then cmd=$(pkg_command "${PKGS[@]}"); say "  From your system's packages:  sudo $cmd"; fi
    [ "$WANT_NODE" = 0 ] || say "  Node.js $NODE_LINE, from nodejs.org into $NODE_DIR (your system's own Node.js is not touched)"
    [ "$WANT_DOCKER" = 0 ] || say "  Docker and Docker Compose, from your system's packages"
    if [ "$ACTION" != check ]; then
      if ! confirm "Install this for you now?" y; then
        say "Nothing was changed. Install it yourself, then run this again."
        [ "$WANT_NODE" = 0 ] || say "Node.js downloads: https://nodejs.org/en/download (it has to end up in /usr/bin or /usr/local/bin)"
        exit 0
      fi
      if [ "${#PKGS[@]}" -gt 0 ]; then say "  Installing ${PKGS[*]}"; pkg_install "${PKGS[@]}" || die "Your system's packages could not be installed. Try: sudo $cmd"; fi
      [ "$WANT_NODE" = 0 ] || install_node
      [ "$WANT_DOCKER" = 0 ] || install_docker
    fi
  fi
  if [ "${#OPT_PKGS[@]}" -gt 0 ]; then
    title "Optional extras: ${OPT_PKGS[*]}"
    if [ "$ACTION" = check ]; then say "  sudo $(pkg_command "${OPT_PKGS[@]}")"
    elif confirm "Install these too?" y; then
      if [ -n "$EL" ] && [[ " ${OPT_PKGS[*]} " == *" ffmpeg-free "* ]]; then
        # ffmpeg is in EPEL, which needs the CRB repository as well.
        pkg_install epel-release || true; if has crb; then crb enable >/dev/null 2>&1 || true; fi
      fi
      for p in "${OPT_PKGS[@]}"; do pkg_install "$p" || note "$p could not be installed; the app works without it"; done
    fi
  fi
}

# ---------------------------------------------------------------- shared install steps
SRC="" TMP="" SUMMARY=""
cleanup() { [ -z "$TMP" ] || rm -rf "${TMP:?}"; }
fetch() { # GitHub repo -> folder
  mkdir -p "$2"; curl -fsSL "https://codeload.github.com/$1/tar.gz/refs/heads/main" | tar xz -C "$2" --strip-components=1 --no-same-owner
}
find_source() { # the apps sit next to this script; if only the script was copied here, download them
  local here=""
  [ -z "${BASH_SOURCE[0]:-}" ] || here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  if [ -n "$here" ] && [ -f "$here/apps/tasktracker/server.js" ]; then SRC=$here; return 0; fi
  say "Downloading the apps from github.com/$REPO"
  fetch "$REPO" "$TMP/src" || die "The download failed."
  SRC=$TMP/src
}
result() { printf '%s\n' "$@" >>"$SUMMARY"; }
make_user() { id "$1" >/dev/null 2>&1 || useradd --system --user-group --home-dir "/var/lib/$1" --shell "$(command -v nologin || echo /usr/sbin/nologin)" "$1"; }
listen_ip() { if [ "$LISTEN" = local ]; then echo 127.0.0.1; else echo 0.0.0.0; fi; }
url_host() { if local_only "$1"; then echo localhost; else server_ip; fi; }
put_code() { # app, folders and files: the new program goes next to the old one
  local a=$1 i; shift
  rm -rf "/opt/${a:?}.new"; mkdir -p "/opt/$a.new"
  for i in "$@"; do cp -r "$SRC/apps/$a/$i" "/opt/$a.new/"; done
  chmod -R u=rwX,go=rX "/opt/$a.new"
}
swap_code() { rm -rf "/opt/${1:?}"; mv "/opt/$1.new" "/opt/$1"; relabel "/opt/$1"; }
write_conf() { # app; settings on stdin. Kept as they are when there are settings already.
  mkdir -p "$CONF"; chmod 755 "$CONF"
  if [ ! -f "$CONF/$1.env" ]; then (umask 077; cat >"$CONF/$1.env.new"); mv "$CONF/$1.env.new" "$CONF/$1.env"; else cat >/dev/null; fi
}
write_unit() { # app, description, command, extra lines
  cat >"/etc/systemd/system/$1.service" <<EOF
# Written by the Treeline installer. Settings are in $CONF/$1.env
[Unit]
Description=$2
After=network-online.target
Wants=network-online.target

[Service]
User=$1
Group=$1
WorkingDirectory=/opt/$1
EnvironmentFile=$CONF/$1.env
ExecStart=$3
Restart=on-failure
RestartSec=5
StateDirectory=$1
StateDirectoryMode=0700
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
PrivateTmp=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
${4:-ProtectHome=yes}

[Install]
WantedBy=multi-user.target
EOF
  relabel "/etc/systemd/system/$1.service"
  systemctl daemon-reload
}
start_and_wait() { # app, address that must answer
  local i
  systemctl enable -q "$1"
  systemctl restart "$1"
  for i in $(seq 60); do
    if curl -ks -o /dev/null -m 3 "$2" && systemctl -q is-active "$1"; then say "  Running"; return 0; fi
    sleep 1
  done
  journalctl -u "$1" -n 15 --no-pager -o cat >&2 || true
  say "  ${NAME[$1]} did not start. See: sudo journalctl -u $1" >&2
  return 1
}
backup_app() {
  local f old
  [ -d "/var/lib/$1" ] && configured "$1" || return 0
  systemctl stop "$1" 2>/dev/null || true
  mkdir -p "$BACKUPS"; chmod 700 "$BACKUPS"
  f="$BACKUPS/$1-$(date +%Y%m%d-%H%M%S).tar.gz"
  (umask 077; tar czf "$f" --exclude="$1/covers" --exclude="$1/cookbooks" -C /var/lib "$1" -C "$CONF" "$1.env")
  say "  Data backed up to $f"
  # Keep the last five.
  find "$BACKUPS" -maxdepth 1 -name "$1-*.tar.gz" | sort -r | tail -n +6 | while IFS= read -r old; do rm -f "${old:?}"; done
}
readable() { # app, folder: say so when the app's own account can't read it
  if ! runuser -u "$1" -- test -r "$2" -a -x "$2"; then
    result "               Note: it can't read $2 yet. Let the user \"$1\" read that folder, then run:" "               sudo systemctl restart $1"
  fi
}

# ---------------------------------------------------------------- questions, all asked before anything is installed
ask_questions() {
  local a new=0 d
  for a in "${APPS[@]}"; do configured "$a" || case $a in timetracker|webmonitor) ;; *) new=1 ;; esac; done
  if [ "$new" = 1 ] && [ -z "$LISTEN" ]; then
    if [ "$YES" = 1 ]; then LISTEN=network; else
      title "Who should be able to open the apps?"
      say "  1) Anyone on your network"
      say "  2) Only this server (for use behind your own web server)"
      ask d "Choose" 1; if [ "$d" = 2 ]; then LISTEN=local; else LISTEN=network; fi
    fi
  fi
  for a in "${APPS[@]}"; do
    if configured "$a"; then continue; fi
    case $a in
      cooktracker)
        [ "$YES" = 1 ] || title "CookTracker"
        [ "$LISTEN" = local ] || [ "$YES" = 1 ] || say "  CookTracker has no login: anyone on your network can use it. Never open its port to the internet."
        ask COOKBOOKS_DIR "  Folder with EPUB and PDF cookbooks, if you have one" "${COOKBOOKS_DIR:-/var/lib/cooktracker/cookbooks}" ;;
      nasify)
        [ "$YES" = 1 ] || title "Nasify"
        ask MUSIC_DIR "  Folder with your music (Nasify only reads it)" "${MUSIC_DIR:-/srv/music}" ;;
      helpdesk)
        [ "$YES" = 1 ] || title "AI Helpdesk"
        if [ "$YES" = 1 ]; then WANT_OLLAMA=0
        elif [ "$WANT_OLLAMA" = 1 ]; then
          say "  It needs Ollama, which runs the AI model. A computer with a graphics card gives much quicker answers."
          if confirm "  Is Ollama already running on another computer?" n; then
            WANT_OLLAMA=0; ask OLLAMA_URL "  Its address, like http://192.0.2.10:11434" ""
          elif ! confirm "  Install Ollama on this server, with the installer from ollama.com?" n; then
            WANT_OLLAMA=0; say "  You can install it later from https://ollama.com and choose it in the helpdesk under Settings."
          fi
        fi
        OLLAMA_URL=${OLLAMA_URL:-http://127.0.0.1:11434}; OLLAMA_URL=${OLLAMA_URL%/}
        ask OLLAMA_MODEL "  Which Ollama model should it use" "${OLLAMA_MODEL:-qwen2.5:14b}" ;;
    esac
  done
}

# ---------------------------------------------------------------- the apps
install_tasktracker() {
  local node port code; node=$(find_node); port=$(port_of tasktracker)
  make_user tasktracker
  put_code tasktracker server.js db.js github.js templates.js trash.js rules.js extras.js mailer.js package.json public
  backup_app tasktracker; swap_code tasktracker
  write_conf tasktracker <<EOF
NODE_ENV=production
HOST=$(listen_ip)
PORT=$port
DATA_DIR=/var/lib/tasktracker
TRUSTED_PROXIES=127.0.0.1
EOF
  write_unit tasktracker "TaskTracker project and task tracker" "$node --disable-warning=ExperimentalWarning server.js"
  start_and_wait tasktracker "http://127.0.0.1:$port/api/status"
  code=$(cat /var/lib/tasktracker/setup-code 2>/dev/null || true)
  if [ -n "$code" ]; then result "TaskTracker    http://$(url_host tasktracker):$port/#/setup/$code" "               Open this link to create the first account. It works once."
  else result "TaskTracker    http://$(url_host tasktracker):$port"; fi
}

install_cooktracker() {
  local py port books; py=$(find_python); port=$(port_of cooktracker)
  make_user cooktracker
  put_code cooktracker cooktracker static deploy/cooktracker-backup.py
  "$py" -m venv /opt/cooktracker.new/venv
  /opt/cooktracker.new/venv/bin/python -m pip install -q --disable-pip-version-check pillow || say "  Pillow could not be installed, so recipe pictures are shown full size."
  backup_app cooktracker; swap_code cooktracker
  write_conf cooktracker <<EOF
HOST=$(listen_ip)
PORT=$port
COOKTRACKER_DATA=/var/lib/cooktracker
COOKTRACKER_EBOOKS=${COOKBOOKS_DIR:-/var/lib/cooktracker/cookbooks}
PYTHONDONTWRITEBYTECODE=1
EOF
  books=$(setting cooktracker COOKTRACKER_EBOOKS)
  if [ "$books" = /var/lib/cooktracker/cookbooks ]; then
    install -d -m 700 -o cooktracker -g cooktracker /var/lib/cooktracker "$books"
    [ -n "$(ls -A "$books")" ] || echo "Put EPUB and PDF cookbooks in this folder, then choose Cookbooks in CookTracker." >"$books/README.txt"
    chown -R cooktracker:cooktracker "$books"
  fi
  write_unit cooktracker "CookTracker recipes, menu plans and shopping lists" "/opt/cooktracker/venv/bin/python -m cooktracker" "ProtectHome=read-only"
  cat >/etc/systemd/system/cooktracker-backup.service <<EOF
[Unit]
Description=Back up CookTracker recipes, plans, lists and pictures

[Service]
Type=oneshot
ExecStart=/opt/cooktracker/venv/bin/python /opt/cooktracker/cooktracker-backup.py
UMask=0077
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/cooktracker /var/backups/cooktracker
EOF
  cat >/etc/systemd/system/cooktracker-backup.timer <<EOF
[Unit]
Description=Nightly CookTracker backup

[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true

[Install]
WantedBy=timers.target
EOF
  install -d -m 700 /var/backups/cooktracker
  systemctl daemon-reload
  start_and_wait cooktracker "http://127.0.0.1:$port/"
  systemctl enable -q --now cooktracker-backup.timer
  result "CookTracker    http://$(url_host cooktracker):$port"
  local_only cooktracker || result "               It has no login: anyone on your network can use it. Never open it to the internet."
  readable cooktracker "$books"
}

install_nasify() {
  local node port music who; node=$(find_node); port=$(port_of nasify)
  make_user nasify
  put_code nasify auth.js charts.js lyrics.js server.js users.js videos.js package.json package-lock.json public
  (cd /opt/nasify.new && PATH="${node%/node}:$PATH" NPM_CONFIG_UPDATE_NOTIFIER=false npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null)
  backup_app nasify; swap_code nasify
  write_conf nasify <<EOF
NODE_ENV=production
HOST=$(listen_ip)
PORT=$port
MUSIC_DIR=${MUSIC_DIR:-/srv/music}
DATA_DIR=/var/lib/nasify
EOF
  music=$(setting nasify MUSIC_DIR)
  [ -e "$music" ] || { mkdir -p "$music"; say "  Created $music; copy your music there"; }
  cat >/usr/sbin/nasify-user <<EOF
#!/bin/sh
# Manage Nasify accounts: nasify-user list | add <name> [--admin] | passwd <name> | admin <name> on|off | delete <name>
cd /opt/nasify && exec runuser -u nasify -- env DATA_DIR=/var/lib/nasify $node /opt/nasify/users.js "\$@"
EOF
  chmod 755 /usr/sbin/nasify-user
  write_unit nasify "Nasify music player" "$node --no-warnings server.js" "ProtectHome=read-only"
  start_and_wait nasify "http://127.0.0.1:$port/login"
  result "Nasify         http://$(url_host nasify):$port"
  if [ ! -f /var/lib/nasify/users.json ]; then
    if [ "$YES" = 0 ]; then
      say "  Create the first Nasify account (an admin)."; ask who "  Username" admin
      nasify-user add "$who" --admin </dev/tty || true
    fi
    [ -f /var/lib/nasify/users.json ] || result "               Create the first account with: sudo nasify-user add <name> --admin"
  fi
  readable nasify "$music"
}

install_helpdesk() {
  local py port ip; py=$(find_python); port=$(port_of helpdesk); ip=$(server_ip)
  make_user helpdesk
  put_code helpdesk helpdesk requirements.txt
  "$py" -m venv /opt/helpdesk.new/venv
  say "  Installing its Python packages (a minute or two)"
  /opt/helpdesk.new/venv/bin/python -m pip install -q --disable-pip-version-check -r /opt/helpdesk.new/requirements.txt
  backup_app helpdesk; swap_code helpdesk
  install -d -m 700 -o helpdesk -g helpdesk /var/lib/helpdesk /var/lib/helpdesk/tls
  if [ ! -f /var/lib/helpdesk/tls/cert.pem ]; then
    (umask 077; openssl req -x509 -newkey rsa:3072 -nodes -days 825 -keyout /var/lib/helpdesk/tls/key.pem -out /var/lib/helpdesk/tls/cert.pem \
      -subj "/CN=helpdesk" -addext "subjectAltName=IP:$ip,IP:127.0.0.1,DNS:localhost,DNS:$(uname -n)" 2>/dev/null)
    chown helpdesk:helpdesk /var/lib/helpdesk/tls/*
  fi
  write_conf helpdesk <<EOF
HELPDESK_BIND=$(listen_ip)
PORT=$port
HELPDESK_PORT=$port
HELPDESK_DATA=/var/lib/helpdesk
HELPDESK_CERT=/var/lib/helpdesk/tls/cert.pem
HELPDESK_KEY=/var/lib/helpdesk/tls/key.pem
HELPDESK_OLLAMA_URL=${OLLAMA_URL:-http://127.0.0.1:11434}
HELPDESK_OLLAMA_MODEL=${OLLAMA_MODEL:-qwen2.5:14b}
PYTHONDONTWRITEBYTECODE=1
EOF
  # CAP_NET_RAW is for ping and traceroute.
  write_unit helpdesk "AI Helpdesk" "/opt/helpdesk/venv/bin/python -m helpdesk" $'ProtectHome=yes\nCapabilityBoundingSet=CAP_NET_RAW\nAmbientCapabilities=CAP_NET_RAW'
  start_and_wait helpdesk "https://127.0.0.1:$port/"
  result "AI Helpdesk    https://$(url_host helpdesk):$port  (your browser warns about the certificate once)"
  if [ -f /var/lib/helpdesk/initial_admin.txt ]; then result "               First sign-in: sudo cat /var/lib/helpdesk/initial_admin.txt"; fi
  if [ "$WANT_OLLAMA" = 1 ]; then
    say "  Installing Ollama and downloading the model (several GB)"
    { curl -fsSL https://ollama.com/install.sh | sh && ollama pull "$(setting helpdesk HELPDESK_OLLAMA_MODEL)"; } || result "               Ollama was not set up fully. See https://ollama.com/download"
  elif ! curl -fsS -m 5 "$(setting helpdesk HELPDESK_OLLAMA_URL)/api/tags" 2>/dev/null | grep -F "\"$(setting helpdesk HELPDESK_OLLAMA_MODEL)\"" >/dev/null; then
    result "               The AI needs Ollama with a model, such as $(setting helpdesk HELPDESK_OLLAMA_MODEL). Choose them in the helpdesk under Settings."
  fi
}

install_timetracker() {
  local token user
  systemctl enable -q --now mariadb php-fpm httpd
  mysql -u root -e 'SELECT 1' >/dev/null 2>&1 || { say "  MariaDB's root account has a password, so Time Tracker's installer can't create its database." >&2; return 1; }
  if selinux_on; then setsebool -P httpd_can_network_connect_db 1; fi
  fetch treelinesoftware/timetracker-web-Public "$TMP/timetracker"
  token=$(setting timetracker INGEST_TOKEN); token=${token:-$(openssl rand -hex 24)}
  INGEST_TOKEN=$token bash "$TMP/timetracker/deploy/install.sh"
  write_conf timetracker <<EOF
PORT=80
INGEST_TOKEN=$token
EOF
  result "Time Tracker   http://$(server_ip)/timetracker/"
  if [ ! -s /etc/httpd/timetracker.htpasswd ]; then
    if [ "$YES" = 0 ]; then ask user "  Username for the Time Tracker dashboard" admin; htpasswd -B /etc/httpd/timetracker.htpasswd "$user" </dev/tty || true; fi
    [ -s /etc/httpd/timetracker.htpasswd ] || result "               Create a login with: sudo htpasswd -B /etc/httpd/timetracker.htpasswd <name>"
  fi
}

install_webmonitor() {
  local dir=/opt/webmonitor port login=""
  fetch treelinesoftware/WebMonitor-Public "$TMP/webmonitor"
  if [ -n "$EL" ]; then
    if installed webmonitor; then bash "$TMP/webmonitor/deploy/rocky-upgrade.sh"
    else
      bash "$TMP/webmonitor/deploy/rocky-install.sh" | tee "$TMP/webmonitor.log"
      login=$(sed -n 's/^Dashboard login: //p' "$TMP/webmonitor.log")
    fi
    write_conf webmonitor <<<"PORT=443"
    result "WebMonitor     https://$(server_ip)/webmonitor/  (your browser warns about the certificate once)"
    if [ -n "$login" ]; then result "               First sign-in: $login"; fi
    return 0
  fi
  port=$(port_of webmonitor)
  mkdir -p "$dir.new"; cp -a "$TMP/webmonitor/." "$dir.new/"
  if [ -f "$dir/.env" ]; then cp -p "$dir/.env" "$dir.new/.env"
  else
    (umask 077; sed -e "s/^WEBMON_DB_PASSWORD=.*/WEBMON_DB_PASSWORD=$(openssl rand -hex 24)/" -e "s/^WEBMON_HTTPS_PORT=.*/WEBMON_HTTPS_PORT=$port/" \
      -e "s/^WEBMON_ADMIN_PASSWORD=.*/WEBMON_ADMIN_PASSWORD=$(openssl rand -hex 8)/" "$dir.new/.env.example" >"$dir.new/.env")
  fi
  rm -rf "${dir:?}"; mv "$dir.new" "$dir"
  write_conf webmonitor <<<"PORT=$port"
  (cd "$dir" && compose up -d --build)
  result "WebMonitor     https://$(server_ip):$port/webmonitor/  (your browser warns about the certificate once)"
  result "               First sign-in: admin, with the WEBMON_ADMIN_PASSWORD in $dir/.env"
}

# ---------------------------------------------------------------- commands
menu() {
  local i=1 a pick answer state
  title "Which apps do you want to install?"
  for a in "${ALL_APPS[@]}"; do
    state=""; if installed "$a"; then state=" ${G}(installed)${N}"; fi
    printf '  %d) %-13s %s%s\n' "$i" "${NAME[$a]}" "${ABOUT[$a]}" "$state"; i=$((i+1))
  done
  while [ "${#APPS[@]}" = 0 ]; do
    ask answer "Type the numbers with spaces between them (for example: 1 3), all, or q to stop" ""
    [ "$answer" != q ] || exit 0
    for pick in ${answer//,/ }; do
      if [ "$pick" = all ]; then APPS=("${ALL_APPS[@]}"); break
      elif [[ $pick =~ ^[1-9]$ ]] && [ "$pick" -le "${#ALL_APPS[@]}" ]; then a=${ALL_APPS[$((pick-1))]}; [[ " ${APPS[*]-} " == *" $a "* ]] || APPS+=("$a")
      else say "  \"$pick\" isn't on the list."; APPS=(); break; fi
    done
  done
}
open_firewall() {
  local a ports=() p
  for a in "$@"; do
    case $a in timetracker) ports+=(80) ;; webmonitor) [ -n "$EL" ] || ports+=("$(port_of webmonitor)") ;; *) local_only "$a" || ports+=("$(port_of "$a")") ;; esac
  done
  [ "${#ports[@]}" -gt 0 ] || return 0
  if has firewall-cmd && systemctl -q is-active firewalld; then
    confirm "Open port(s) ${ports[*]} in this server's firewall (firewalld)?" y || return 0
    for p in "${ports[@]}"; do firewall-cmd -q --permanent --add-port="$p/tcp"; done; firewall-cmd -q --reload
  elif has ufw && ufw status 2>/dev/null | grep 'Status: active' >/dev/null; then
    confirm "Open port(s) ${ports[*]} in this server's firewall (ufw)?" y || return 0
    for p in "${ports[@]}"; do ufw allow "$p/tcp" >/dev/null; done
  fi
}
run_checks() {
  local a keep=() names=""
  check_server
  for a in "${APPS[@]}"; do check_app "$a"; done
  if [ "${#BLOCKED[@]}" -gt 0 ]; then
    for a in "${APPS[@]}"; do if [[ " ${BLOCKED[*]} " == *" $a "* ]]; then names="$names${names:+, }${NAME[$a]}"; else keep+=("$a"); fi; done
    title "Can't be installed as things are: $names"
    APPS=("${keep[@]+"${keep[@]}"}")
  fi
}
do_install() {
  local a rc good=() failed=()
  [ "$(id -u)" = 0 ] || die "Run this with sudo, so it can install the apps. To only check this server: ./install.sh check"
  if [ "${#APPS[@]}" = 0 ]; then [ "$YES" = 0 ] || die "With --yes, name the apps to install: ${ALL_APPS[*]}"; menu; fi
  run_checks
  [ "${#APPS[@]}" -gt 0 ] || exit 1
  if [ "${#BLOCKED[@]}" -gt 0 ]; then confirm "Carry on with the others?" y || exit 0; fi
  missing_software
  ask_questions
  TMP=$(mktemp -d); trap cleanup EXIT; SUMMARY=$TMP/summary; : >"$SUMMARY"
  case " ${APPS[*]} " in *" tasktracker "*|*" cooktracker "*|*" nasify "*|*" helpdesk "*) find_source ;; esac
  for a in "${APPS[@]}"; do
    title "Installing ${NAME[$a]}"
    set +e; (trap - EXIT; set -e; "install_$a"); rc=$?; set -e       # one app failing must not stop the others
    if [ "$rc" = 0 ]; then good+=("$a"); else failed+=("${NAME[$a]}"); bad "${NAME[$a]} was not installed"; fi
  done
  [ "${#good[@]}" = 0 ] || open_firewall "${good[@]}"
  if [ -s "$SUMMARY" ]; then title "Ready"; cat "$SUMMARY"; say ""; say "Settings are in $CONF. See what is running with: sudo ./install.sh status"; fi
  [ "${#failed[@]}" = 0 ] || die "Not installed: ${failed[*]}. The messages above say why."
}
do_check() {
  [ "${#APPS[@]}" -gt 0 ] || APPS=("${ALL_APPS[@]}")
  run_checks; missing_software
  say ""; say "Nothing was changed. To install: sudo ./install.sh"
  [ "${#BLOCKED[@]}" = 0 ]
}
do_status() {
  local a any=0 s
  for a in "${ALL_APPS[@]}"; do
    installed "$a" || continue; any=1
    case $a in
      timetracker) s=$(systemctl is-active httpd || true) ;;
      webmonitor) if [ -n "$EL" ]; then s=$(systemctl is-active httpd || true); elif (cd /opt/webmonitor && compose ps -q 2>/dev/null | grep . >/dev/null); then s=active; else s=stopped; fi ;;
      *) s=$(systemctl is-active "$a" || true) ;;
    esac
    printf '  %-13s %-9s port %s\n' "${NAME[$a]}" "$s" "$(port_of "$a")"
  done
  [ "$any" = 1 ] || say "No apps from this installer are on this server."
}
update_node() { # the Node.js that came with this installer needs security updates too
  local latest a
  [ -x "$NODE_DIR/bin/node" ] || return 0
  latest=$(curl -fsSL "https://nodejs.org/dist/latest-v$NODE_LINE.x/SHASUMS256.txt" | sed -n "s/.*node-\(v[0-9.]*\)-linux-$CPU\.tar\.xz$/\1/p") || return 0
  [ -n "$latest" ] && [ "$latest" != "$("$NODE_DIR/bin/node" -v)" ] || return 0
  title "Updating Node.js"; install_node
  for a in tasktracker nasify; do if installed "$a"; then systemctl restart "$a"; fi; done
}
do_update() {
  local a
  [ "$(id -u)" = 0 ] || die "Run this with sudo."
  if [ "${#APPS[@]}" = 0 ]; then for a in "${ALL_APPS[@]}"; do if installed "$a"; then APPS+=("$a"); fi; done; fi
  [ "${#APPS[@]}" -gt 0 ] || die "No apps from this installer are on this server."
  for a in "${APPS[@]}"; do installed "$a" || die "${NAME[$a]} isn't installed."; done
  update_node
  do_install
}
do_uninstall() {
  local a answer
  [ "$(id -u)" = 0 ] || die "Run this with sudo."
  [ "${#APPS[@]}" -gt 0 ] || die "Name the apps to remove."
  for a in "${APPS[@]}"; do configured "$a" || die "${NAME[$a]} wasn't installed by this installer."; done
  for a in "${APPS[@]}"; do
    title "Removing ${NAME[$a]}"
    if [ "$a" = webmonitor ] && [ -n "$EL" ]; then say "  WebMonitor has its own steps: https://github.com/treelinesoftware/WebMonitor-Public/blob/main/docs/install-rocky.md"; continue; fi
    if [ "$PURGE" = 1 ] && [ "$YES" = 0 ]; then
      ask answer "  This deletes all of ${NAME[$a]}'s data for good. Type $a to confirm" ""; [ "$answer" = "$a" ] || { say "  Skipped."; continue; }
    fi
    case $a in
      timetracker)
        systemctl disable -q --now timetracker-report.timer 2>/dev/null || true
        rm -rf /var/www/html/timetracker
        rm -f /etc/httpd/conf.d/timetracker.conf /etc/systemd/system/timetracker-report.service /etc/systemd/system/timetracker-report.timer
        systemctl reload httpd || true
        if [ "$PURGE" = 1 ]; then
          mysql -u root -e "DROP DATABASE IF EXISTS timetracker; DROP USER IF EXISTS 'timetracker'@'localhost'"
          rm -f /etc/httpd/timetracker.htpasswd /etc/treeline/timetracker.env
        fi ;;
      webmonitor)
        if [ "$PURGE" = 1 ]; then (cd /opt/webmonitor && compose down -v); rm -rf /opt/webmonitor; rm -f /etc/treeline/webmonitor.env
        else (cd /opt/webmonitor && compose down); fi ;;
      *)
        systemctl disable -q --now "$a" 2>/dev/null || true
        rm -rf "/opt/${a:?}"
        rm -f "/etc/systemd/system/${a:?}.service"
        case $a in
          cooktracker) systemctl disable -q --now cooktracker-backup.timer 2>/dev/null || true
                       rm -f /etc/systemd/system/cooktracker-backup.service /etc/systemd/system/cooktracker-backup.timer ;;
          nasify) rm -f /usr/sbin/nasify-user ;;
        esac
        if [ "$PURGE" = 1 ]; then rm -rf "/var/lib/${a:?}"; rm -f "/etc/treeline/${a:?}.env"; userdel "$a" 2>/dev/null || true; fi ;;
    esac
    systemctl daemon-reload
    if [ "$PURGE" = 1 ]; then say "  Removed, with its data. Backups, if any, are still in /var/backups."; else say "  Removed. Its data is kept; install it again to carry on."; fi
  done
}

main() {
  local a
  while [ $# -gt 0 ]; do
    case $1 in
      install|check|list|status|update|uninstall) ACTION=$1 ;;
      help|-h|--help) usage; exit 0 ;;
      -y|--yes) YES=1 ;;
      --purge) PURGE=1 ;;
      --listen) LISTEN=${2:-}; [[ $LISTEN =~ ^(network|local)$ ]] || die "--listen takes network or local"; shift ;;
      all) APPS=("${ALL_APPS[@]}") ;;
      *) [ -n "${NAME[$1]:-}" ] || die "Unknown option or app: $1 (apps: ${ALL_APPS[*]})"; APPS+=("$1") ;;
    esac
    shift
  done
  detect
  case $ACTION in
    list) for a in "${ALL_APPS[@]}"; do printf '  %-12s %-13s %s\n' "$a" "${NAME[$a]}" "${ABOUT[$a]}"; done ;;
    *) "do_$ACTION" ;;
  esac
}
main "$@"
