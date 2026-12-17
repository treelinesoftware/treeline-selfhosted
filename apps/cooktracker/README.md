# CookTracker

Recipes, menu plans and shopping lists, with import from EPUB and PDF cookbooks. Needs Python 3.10 or newer. Pillow (smaller pictures) and `pdftotext` (PDF cookbooks) are optional.

**It has no login.** Keep it on a network you trust.

Install it with the [installer](../../README.md): `sudo ./install.sh install cooktracker`

| Setting | Meaning |
|---|---|
| `HOST`, `PORT` | Address and port to listen on |
| `COOKTRACKER_DATA` | Folder for the database and pictures |
| `COOKTRACKER_EBOOKS` | Folder with cookbooks |
| `SHOPTRACKER_PROJECT`, `SHOPTRACKER_KEY` | Needed only to send lists to ShopTracker; not included |
