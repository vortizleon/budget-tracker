"""Settings > Start from zero: erases every row, seeds what a fresh install has, keeps a
backup of the local database first, and can't be triggered by a stray request."""
import sqlite3

from backend import api, card_terms, crud, reset

CONFIRM = {"confirm": "DELETE EVERYTHING"}


def tx_total(client):
    return client.get("/api/transactions").json()["total"]


def fill(client):
    card = client.post("/api/cards", json={"name": "Old card", "card_type": "credit"}).json()
    client.post("/api/categories", json={"name": "My own category", "category_type": "expense"})
    r = client.post("/api/transactions", json={"date": "2026-10-01", "amount": "1000", "currency": "CRC",
                                               "commerce_name": "Old shop", "transaction_type": "purchase",
                                               "card_id": card["id"]})
    assert r.status_code == 201, r.text
    card_terms.path().write_text("[[card]]\nname = \"Old card\"\n")


def test_needs_the_exact_confirmation(client):
    fill(client)
    for body in ({}, {"confirm": "yes"}, {"confirm": "delete everything"}):
        assert client.post("/api/maintenance/reset", json=body).status_code == 400
    assert tx_total(client) == 1


def test_erases_everything_and_starts_like_a_fresh_install(client):
    fill(client)
    r = client.post("/api/maintenance/reset", json=CONFIRM)
    assert r.status_code == 200, r.text

    assert tx_total(client) == 0
    assert client.get("/api/cards").json() == []
    names = sorted(c["name"] for c in client.get("/api/categories").json())
    assert names == sorted(name for name, *_ in crud.DEFAULT_CATEGORIES)   # "My own category" is gone
    assert len(client.get("/api/email-sources").json()) == 3                 # BAC x2 + Promerica
    assert not card_terms.path().exists()

    # The backup holds the data as it was.
    backup = r.json()["backup"]
    with sqlite3.connect(backup) as copy:
        assert copy.execute("select name from cards").fetchall() == [("Old card",)]
    assert backup.endswith(".db")
    toml_copies = list((card_terms.path().parent / "backups").glob("*before-reset-*.toml"))
    assert toml_copies and "Old card" in toml_copies[-1].read_text()


def test_refused_while_a_gmail_sync_runs(client):
    fill(client)
    assert api._sync_lock.acquire(blocking=False)
    try:
        assert client.post("/api/maintenance/reset", json=CONFIRM).status_code == 409
    finally:
        api._sync_lock.release()
    assert tx_total(client) == 1


def test_keeps_only_the_last_backups(client):
    import shutil
    folder = card_terms.path().parent / "backups"
    shutil.rmtree(folder, ignore_errors=True)          # the test database folder is shared
    for i in range(reset.KEEP_BACKUPS + 2):
        reset.backup(f"20260101-0000{i:02d}")
    db_stem = reset._database_file().stem
    kept = sorted(p.name for p in folder.glob(f"{db_stem}-before-reset-2026*.db"))
    assert len(kept) == reset.KEEP_BACKUPS and kept[0].endswith("000002.db")
