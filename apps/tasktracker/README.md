# TaskTracker

Projects and tasks for teams. Needs Node.js 22.13 or newer and no other packages.

Install it with the [installer](../../README.md): `sudo ./install.sh install tasktracker`

To try it without installing: `DATA_DIR=./data node server.js`, then open the address and use the code in `data/setup-code`.

| Setting | Meaning |
|---|---|
| `HOST`, `PORT` | Address and port to listen on |
| `DATA_DIR` | Folder for the database and uploaded files |
| `TRUSTED_PROXIES` | Addresses of web servers in front of it, separated by commas |
| `SYNC_MINUTES` | Minutes between GitHub syncs |
