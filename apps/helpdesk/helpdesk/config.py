"""Static configuration. Runtime-tunable settings live in the DB (see db.DEFAULT_SETTINGS)."""
import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("HELPDESK_DATA", BASE_DIR / "data"))
DB_PATH = DATA_DIR / "helpdesk.db"
VAULT_KEY_PATH = DATA_DIR / "vault.key"
LOG_DIR = DATA_DIR / "collected"
INITIAL_ADMIN_FILE = DATA_DIR / "initial_admin.txt"
STATIC_DIR = Path(__file__).resolve().parent / "static"

SESSION_HOURS = int(os.environ.get("HELPDESK_SESSION_HOURS", "12"))
# Set to 0 only when serving plain HTTP for a first test on a trusted LAN.
SECURE_COOKIES = os.environ.get("HELPDESK_SECURE_COOKIES", "1") == "1"

for d in (DATA_DIR, LOG_DIR):
    d.mkdir(parents=True, exist_ok=True)
