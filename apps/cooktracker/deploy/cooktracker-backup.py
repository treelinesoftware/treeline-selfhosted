#!/usr/bin/env python3
"""Nightly copy of CookTracker's recipes, plans, lists and pictures.

Safe while the app is running: the database is copied with SQLite's own backup.
Old copies are removed only after a new one has been written and checked.
"""
import argparse
import os
import re
import sqlite3
import sys
import tarfile
import tempfile
from datetime import datetime, timedelta
from pathlib import Path

NAME = re.compile(r"cooktracker-(\d{8}-\d{6})\.tar\.gz")


def copy_database(source, target):
    src = sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True, timeout=60)
    dst = sqlite3.connect(target)
    try:
        src.backup(dst)
        dst.execute("PRAGMA journal_mode=DELETE")
        result = dst.execute("PRAGMA integrity_check").fetchone()[0]
        if result != "ok":
            raise RuntimeError(f"database copy failed its check: {result}")
    finally:
        dst.close()
        src.close()


def verify(archive):
    """Read the whole archive back, which also checks its checksum."""
    names = set()
    with tarfile.open(archive) as tar:
        for member in tar:
            names.add(member.name)
            if member.isfile():
                f = tar.extractfile(member)
                while f.read(1 << 20):
                    pass
    if "cooktracker.sqlite" not in names:
        raise RuntimeError("the database is missing from the backup")


def prune(dest, keep, now):
    """Keep everything from the last `keep` days, and never fewer than `keep` copies."""
    copies = sorted((p for p in dest.iterdir() if NAME.fullmatch(p.name)), reverse=True)
    cutoff = (now - timedelta(days=keep)).strftime("%Y%m%d-%H%M%S")
    removed = [p for p in copies[keep:] if NAME.fullmatch(p.name).group(1) < cutoff]
    for path in removed:
        path.unlink()
    return removed


def backup(data, dest, keep=14, now=None):
    now = now or datetime.now()
    final = dest / f"cooktracker-{now:%Y%m%d-%H%M%S}.tar.gz"
    with tempfile.TemporaryDirectory(prefix=".partial-", dir=dest) as tmp:
        db, partial = Path(tmp, "cooktracker.sqlite"), Path(tmp, "backup.tar.gz")
        copy_database(data / "cooktracker.sqlite", db)
        with tarfile.open(partial, "w:gz", compresslevel=6) as tar:
            tar.add(db, "cooktracker.sqlite")
            if (data / "images").is_dir():
                tar.add(data / "images", "images")
        verify(partial)
        with open(partial, "rb") as f:
            os.fsync(f.fileno())
        partial.rename(final)
    return final, prune(dest, keep, now)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=Path("/var/lib/cooktracker"))
    parser.add_argument("--dest", type=Path, default=Path("/var/backups/cooktracker"))
    parser.add_argument("--keep", type=int, default=14)
    args = parser.parse_args()
    if args.keep < 1:
        sys.exit("--keep must be at least 1")
    made, removed = backup(args.data, args.dest, args.keep)
    print(f"Saved {made} ({made.stat().st_size / 1e6:.1f} MB), removed {len(removed)} old")
