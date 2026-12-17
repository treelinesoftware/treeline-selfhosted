# Treeline self-hosted apps

Six apps from [Treeline Software](https://treelinesoftware.ca) that run on your own Linux server, and one installer for all of them. You pick the apps. The installer checks the server, tells you what is missing, and either installs that for you or shows you the command to do it yourself.

| App | What it does | Login | Address after install |
|---|---|---|---|
| **TaskTracker** | Projects and tasks for teams | Yes | `http://your-server:3400` |
| **CookTracker** | Recipes, menu plans and shopping lists | **No** | `http://your-server:8090` |
| **Nasify** | Web player for your own music files | Yes | `http://your-server:3200` |
| **AI Helpdesk** | IT helpdesk with an AI assistant that runs on your own hardware | Yes | `https://your-server:8443` |
| **Time Tracker** | Shows where computer time goes | Yes | `http://your-server/timetracker/` |
| **WebMonitor** | Network and server monitoring | Yes | `https://your-server/webmonitor/` (port 9443 with Docker) |

## Quick start

```bash
git clone https://github.com/treelinesoftware/treeline-selfhosted.git
cd treeline-selfhosted
./install.sh check        # optional: looks at the server, changes nothing
sudo ./install.sh
```

Without git, download only the script. It fetches the rest itself:

```bash
curl -fsSLO https://raw.githubusercontent.com/treelinesoftware/treeline-selfhosted/main/install.sh
sudo bash install.sh
```

The installer then:

1. shows the list of apps, and you type the numbers you want (`1 3`, or `all`);
2. checks the server and each app you picked;
3. lists missing software and asks **"Install this for you now?"** If you say no, it prints what to install and stops without changing anything;
4. asks a few questions, such as where your music is;
5. installs the apps, starts them, and prints their addresses and how to sign in the first time.

If one app can't be installed, the others still are.

## What you need

A 64-bit server with systemd, and root access through `sudo`. 1 GB of memory is enough for the small apps; allow 2 GB or more for WebMonitor.

| System | TaskTracker, CookTracker, Nasify, AI Helpdesk | Time Tracker | WebMonitor |
|---|---|---|---|
| Debian 12, 13 | Yes | No | Yes, with Docker |
| Ubuntu 22.04, 24.04 | Yes | No | Yes, with Docker |
| Rocky, Alma, RHEL 9, 10 | Yes | Yes | Yes, with Apache |
| Fedora | Yes | Yes | Yes, with Docker |

Software each app uses:

| App | Required | Optional |
|---|---|---|
| TaskTracker | Node.js 22.13 or newer | |
| CookTracker | Python 3.10 or newer | `pdftotext`, to read PDF cookbooks |
| Nasify | Node.js 22.13 or newer | `ffmpeg`, for WMA, APE and AIFF files and for videos |
| AI Helpdesk | Python 3.10 or newer, OpenSSL, and [Ollama](https://ollama.com) here or on another computer | `ping`, `traceroute` |
| Time Tracker | Apache, PHP, MariaDB | |
| WebMonitor | Apache, PHP, MariaDB, or Docker with Compose | |

### Installing the software yourself

`./install.sh check` prints the exact command for your server. For the four apps in this repository it comes down to:

```bash
# Debian and Ubuntu
sudo apt-get install curl tar openssl python3 python3-venv
```

```bash
# Rocky, Alma and RHEL 9 (on 10 and on Fedora, use python3 python3-pip instead of python3.12)
sudo dnf install curl tar openssl python3.12
```

Node.js is often too old in the system's own packages. When it is, the installer offers to download the current version 24 from nodejs.org, checks it against the published checksum, and puts it in `/opt/treeline/node`, where only these apps use it. If you install Node.js yourself, it has to be in `/usr/bin` or `/usr/local/bin`: a copy in your home folder (nvm) can't be used by a service.

## Commands

```text
sudo ./install.sh                       pick apps from a menu
sudo ./install.sh install nasify ...    install these apps
     ./install.sh check [app ...]       check the server only
     ./install.sh list                  what each app is
sudo ./install.sh status                what is installed and running
sudo ./install.sh update [app ...]      back up, then update
sudo ./install.sh uninstall app ...     remove apps, keep their data
```

App names: `tasktracker` `cooktracker` `nasify` `helpdesk` `timetracker` `webmonitor`

| Option | Meaning |
|---|---|
| `--yes` | Ask nothing: use the defaults and install missing software. Name the apps. |
| `--listen network` | Other computers can open the apps (default) |
| `--listen local` | Only the server itself can, for use behind your own web server |
| `--purge` | With `uninstall`: also delete the app's data, for good |

Answers can be given up front, which is useful with `--yes`:

```bash
sudo MUSIC_DIR=/srv/music NASIFY_PORT=3300 ./install.sh --yes nasify
```

Available: `MUSIC_DIR`, `COOKBOOKS_DIR`, `OLLAMA_URL`, `OLLAMA_MODEL`, and for the four apps in this repository `TASKTRACKER_PORT`, `COOKTRACKER_PORT`, `NASIFY_PORT`, `HELPDESK_PORT`. `WEBMONITOR_PORT` works with Docker only.

## First sign-in

- **TaskTracker:** open the setup link the installer prints. It works once and creates the first account.
- **CookTracker:** no login. Anyone who can reach it can use it.
- **Nasify:** the installer asks for a first account. Add more with `sudo nasify-user add <name>`, or `--admin` for an admin.
- **AI Helpdesk:** `sudo cat /var/lib/helpdesk/initial_admin.txt`. You have to change the password when you sign in.
- **Time Tracker:** the installer asks for a login. Add more with `sudo htpasswd -B /etc/httpd/timetracker.htpasswd <name>`.
- **WebMonitor:** the installer prints the login. With Docker, the password is in `/opt/webmonitor/.env`.

## Where things are

This applies to TaskTracker, CookTracker, Nasify and AI Helpdesk:

| What | Where |
|---|---|
| Program | `/opt/<app>` |
| Data | `/var/lib/<app>` |
| Settings | `/etc/treeline/<app>.env` |
| Backups made before an update | `/var/backups/treeline` (the last five for each app) |
| Log | `sudo journalctl -u <app>` |

After changing a settings file, run `sudo systemctl restart <app>`. Installing again keeps your settings and data.

Time Tracker and WebMonitor come from their own repositories, [timetracker-web-Public](https://github.com/treelinesoftware/timetracker-web-Public) and [WebMonitor-Public](https://github.com/treelinesoftware/WebMonitor-Public), and are installed the way those describe.

## Updating, backing up, removing

```bash
git pull
sudo ./install.sh update
```

An update first copies each app's data and settings to `/var/backups/treeline`. Cookbook files and cached covers are left out. Those backups are only made when you update, so include `/var/lib/<app>` and `/etc/treeline` in your own regular backups. CookTracker also makes a nightly backup in `/var/backups/cooktracker`. Time Tracker and the Docker version of WebMonitor are not backed up by this installer.

To go back to a backup:

```bash
sudo systemctl stop tasktracker
sudo tar xzf /var/backups/treeline/tasktracker-DATE.tar.gz -C /var/lib tasktracker
sudo systemctl start tasktracker
```

`sudo ./install.sh uninstall nasify` removes the program and keeps the data. Add `--purge` to delete the data too; it asks you to type the app's name first. Software such as Node.js, Docker and system packages is left in place, and so are firewall ports that were opened. WebMonitor on Rocky, Alma and RHEL has [its own removal steps](https://github.com/treelinesoftware/WebMonitor-Public/blob/main/docs/install-rocky.md).

## Security

These apps are meant for a home or office network. Before you let anyone in from the internet:

- **Use HTTPS.** TaskTracker, CookTracker, Nasify and Time Tracker use plain HTTP, so passwords are readable on the way. Install with `--listen local` and put a web server with a certificate in front. With [Caddy](https://caddyserver.com) that is:

  ```text
  tasks.example.com {
      reverse_proxy 127.0.0.1:3400
  }
  ```

- **Never expose CookTracker directly.** It has no login. Put it behind a VPN or a web server that asks for a password.
- AI Helpdesk and WebMonitor make their own certificate, so browsers show a warning the first time.

The installer opens firewall ports only after asking (with `--yes`, it opens them). The four apps in this repository each run under their own account, with no access to other apps' data.

## Good to know

- **AI Helpdesk** is the free edition: up to 25 managed systems, 2 staff accounts and 100 AI-handled tickets a month. It shows sponsor cards to staff and fetches the list of cards from treelinesoftware.ca about every 6 hours. Tickets are sent to the Ollama server you choose, not to Treeline. The suggested model, `qwen2.5:14b`, is a download of several GB and is slow without a graphics card; you can choose a smaller one.
- **CookTracker** can send lists to ShopTracker only with a project and key that are not included here. Everything else works without them.
- **Nasify** reads your music folder and never changes it. The account `nasify` must be allowed to read that folder; the installer tells you when it can't.

## Problems

| What you see | What to do |
|---|---|
| `port ... is in use` | Choose another: `sudo NASIFY_PORT=3300 ./install.sh` |
| `already on this server, but not from this installer` | The app was installed another way. The installer leaves it alone. |
| `... did not start` | `sudo journalctl -u <app> -n 50` |
| It works on the server but not from other computers | Open the port in the firewall, and check that `HOST` (`HELPDESK_BIND` for the helpdesk) in `/etc/treeline/<app>.env` is `0.0.0.0` |
| `ffmpeg-free could not be installed` | Nasify still plays MP3, FLAC, M4A and OGG. Install `ffmpeg` later and restart Nasify. |
| `no Docker Compose 2` | Follow [Docker's own instructions](https://docs.docker.com/engine/install/), then run the installer again |

## What has been tested

Installs were run in clean containers of Debian 12 and 13, Ubuntu 22.04 and 24.04, and Rocky Linux 9 and 10. WebMonitor with Docker was tested on Debian 13 and Ubuntu 24.04. Not tested yet: a server with SELinux enforcing, ARM processors, Fedora, Alma and RHEL installs, opening firewall ports, and the option that installs Ollama for you. If something goes wrong, please [open an issue](https://github.com/treelinesoftware/treeline-selfhosted/issues).

## Licence

The installer and all six apps, including WebMonitor and Time Tracker in their own repositories, are under the [PolyForm Noncommercial License 1.0.0](LICENSE.md). You may use, change and share them for any noncommercial purpose. Commercial use, including selling them, needs permission: [contact Treeline Software](https://treelinesoftware.ca/#contact).

WebMonitor Pro and the AI Helpdesk subscription are sold separately. Software the installer downloads, such as Node.js and Ollama, has its own terms.

## For maintainers

`apps/` is copied from the apps' own source folders. Don't edit it here, apart from the READMEs.

```bash
tools/sync-apps.sh <source folder>    # refresh apps/, put in neutral defaults, then check for private details
tools/check-private.sh                # only the check; run it before every push
```
