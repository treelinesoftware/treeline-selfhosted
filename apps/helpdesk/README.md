# AI Helpdesk (free edition)

An IT helpdesk whose AI assistant runs on your own hardware through [Ollama](https://ollama.com). Needs Python 3.10 or newer.

The free edition manages up to 25 systems, with 2 staff accounts and 100 AI-handled tickets a month, and shows sponsor cards to staff. Other editions: [treelinesoftware.ca](https://treelinesoftware.ca).

Install it with the [installer](../../README.md): `sudo ./install.sh install helpdesk`

| Setting | Meaning |
|---|---|
| `HELPDESK_BIND`, `HELPDESK_PORT` | Address and port to listen on |
| `HELPDESK_DATA` | Folder for the database |
| `HELPDESK_CERT`, `HELPDESK_KEY` | HTTPS certificate and key |
| `HELPDESK_OLLAMA_URL`, `HELPDESK_OLLAMA_MODEL` | Starting values; change them later in the helpdesk under Settings |
