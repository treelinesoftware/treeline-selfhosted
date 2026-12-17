# Nasify

A web player for the music files on your own server or NAS. It only reads your music folder. Needs Node.js; `ffmpeg` is optional.

Install it with the [installer](../../README.md): `sudo ./install.sh install nasify`

| Setting | Meaning |
|---|---|
| `HOST`, `PORT` | Address and port to listen on |
| `MUSIC_DIR` | Your music |
| `VIDEO_DIR` | Folder for music videos |
| `DATA_DIR` | Accounts, playlists and the library index |
| `RESCAN_HOURS` | Hours between library scans |

Accounts: `sudo nasify-user list | add <name> [--admin] | passwd <name> | admin <name> on|off | delete <name>`
