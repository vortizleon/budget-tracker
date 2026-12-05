"""Start from zero: erase every row the app stores, then seed what a fresh install has
(default categories and bank senders). The Gmail login (token.json / credentials.json)
is not data and stays.

The local app first copies the database and card_terms.toml to backups/ next to the
database (the last 5 reset copies are kept). The browser version keeps no copy - there
"start from zero" should really empty the browser, and the page offers a backup download
before asking.
"""
import sqlite3
import sys
from datetime import datetime
from pathlib import Path
from typing import Optional

from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session

from . import card_terms, crud, database

KEEP_BACKUPS = 5
CONFIRMATION = "DELETE EVERYTHING"      # the API refuses anything else, so a stray call can't wipe data


def _database_file() -> Optional[Path]:
    name = make_url(database.DATABASE_URL).database
    return Path(name) if name and name != ":memory:" else None


def backup(stamp: str) -> Optional[Path]:
    """Copy the database (consistently, via SQLite's backup API) and card_terms.toml."""
    db_file = _database_file()
    if not db_file or not db_file.exists():
        return None
    folder = db_file.parent / "backups"
    folder.mkdir(exist_ok=True)
    db_prefix = f"{db_file.stem}-before-reset-"
    terms = card_terms.path()
    terms_prefix = f"{terms.stem}-before-reset-"
    target = folder / f"{db_prefix}{stamp}.db"
    source, copy = sqlite3.connect(db_file), sqlite3.connect(target)
    try:
        source.backup(copy)
    finally:
        copy.close()
        source.close()
    if terms.exists():
        (folder / f"{terms_prefix}{stamp}.toml").write_bytes(terms.read_bytes())
    stamps = sorted((p.name[len(db_prefix):-len(".db")] for p in folder.glob(f"{db_prefix}*.db")), reverse=True)
    for old in stamps[KEEP_BACKUPS:]:
        (folder / f"{db_prefix}{old}.db").unlink(missing_ok=True)
        (folder / f"{terms_prefix}{old}.toml").unlink(missing_ok=True)
    return target


def reset_all(db: Session) -> dict:
    in_browser = sys.platform == "emscripten"
    saved = None if in_browser else backup(datetime.now().strftime("%Y%m%d-%H%M%S"))
    # Children before parents, in one transaction: all of it goes, or none of it.
    for table in reversed(database.Base.metadata.sorted_tables):
        db.execute(table.delete())
    db.commit()
    card_terms.path().unlink(missing_ok=True)

    from .init_db import create_default_email_sources   # same seed as a fresh install
    categories = crud.add_default_categories(db)
    create_default_email_sources(db)
    return {"backup": str(saved) if saved else None, "categories": len(categories)}
