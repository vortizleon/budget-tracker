"""Excluding a charge from spending (e.g. a card lent to family).

An excluded purchase stays in the transaction list but must not count toward
spending totals, card totals or category analytics. Toggling it back restores it.
"""
import uuid
from datetime import date
from decimal import Decimal


def uid():
    return uuid.uuid4().hex[:8].upper()


def make_card(client):
    r = client.post("/api/cards", json={"name": f"Card-{uid()}", "card_type": "credit"})
    assert r.status_code == 201, r.text
    return r.json()


def make_category(client):
    r = client.post("/api/categories", json={"name": f"Cat-{uid()}", "category_type": "expense"})
    assert r.status_code == 201, r.text
    return r.json()


def new_purchase(client, **overrides):
    body = {"date": "2026-10-01", "amount": "10000", "currency": "CRC",
            "commerce_name": f"Shop-{uid()}", "transaction_type": "purchase"}
    body.update(overrides)
    r = client.post("/api/transactions", json=body)
    assert r.status_code == 201, r.text
    return r.json()


def card_spent_crc(client, card_id):
    cards = client.get("/api/cards").json()
    return Decimal(str(next(c for c in cards if c["id"] == card_id)["total_spent_crc"]))


def category_total(client, category_id):
    rows = client.get("/api/analytics/spending-by-category",
                      params={"start_date": "2026-10-01", "end_date": "2026-10-31"}).json()
    return sum((Decimal(str(r["total_amount"])) for r in rows if r["category_id"] == category_id), Decimal(0))


def test_new_transactions_are_not_excluded_by_default(client):
    tx = new_purchase(client)
    assert tx["excluded"] is False


def test_excluded_purchase_is_dropped_from_card_and_category_totals(client):
    card, cat = make_card(client), make_category(client)
    kept = new_purchase(client, card_id=card["id"], category_id=cat["id"], amount="10000")
    lent = new_purchase(client, card_id=card["id"], category_id=cat["id"], amount="50000")
    assert card_spent_crc(client, card["id"]) == Decimal("60000")
    assert category_total(client, cat["id"]) == Decimal("60000")

    r = client.put(f"/api/transactions/{lent['id']}", json={"excluded": True})
    assert r.status_code == 200, r.text
    assert r.json()["excluded"] is True

    assert card_spent_crc(client, card["id"]) == Decimal("10000")
    assert category_total(client, cat["id"]) == Decimal("10000")

    # Still listed, so it can be found and re-included.
    listed = client.get("/api/transactions", params={"limit": 500}).json()["transactions"]
    assert lent["id"] in [t["id"] for t in listed]
    assert kept["id"] != lent["id"]


def test_reincluding_restores_the_spending(client):
    card = make_card(client)
    tx = new_purchase(client, card_id=card["id"], amount="20000")
    client.put(f"/api/transactions/{tx['id']}", json={"excluded": True})
    assert card_spent_crc(client, card["id"]) == Decimal("0")

    client.put(f"/api/transactions/{tx['id']}", json={"excluded": False})
    assert card_spent_crc(client, card["id"]) == Decimal("20000")


def test_excluded_purchase_is_dropped_from_dashboard_summary(client):
    tx = new_purchase(client, currency="USD", amount="30", date="2000-01-01")
    before = client.get("/api/analytics/dashboard-summary").json()
    client.put(f"/api/transactions/{tx['id']}", json={"excluded": True})
    after = client.get("/api/analytics/dashboard-summary").json()
    assert Decimal(str(before["total_spent_usd"])) - Decimal(str(after["total_spent_usd"])) == Decimal("30")


def test_rules_reach_transactions_with_no_category_and_the_list_can_show_them(client):
    """Lines imported from a statement have no category at all (not "Uncategorized"):
    re-applying the rules must still reach them, and the list can filter to them."""
    from backend import models
    from backend.database import SessionLocal
    cat = client.post("/api/categories", json={"name": "Transfers", "category_type": "expense"}).json()
    db = SessionLocal()
    try:
        db.add(models.Transaction(date=date(2026, 10, 1), amount=5000, currency="CRC",
                                  commerce_name="SINPE MOVIL Almuerzo", transaction_type="purchase"))
        db.add(models.Transaction(date=date(2026, 10, 2), amount=7000, currency="CRC",
                                  commerce_name="CAFE PRUEBA", transaction_type="purchase"))
        db.commit()
    finally:
        db.close()

    def rows(qs):
        body = client.get(f"/api/transactions?{qs}").json()
        return body["transactions"]

    assert sorted(t["commerce_name"] for t in rows("category_ids=none")) == ["CAFE PRUEBA", "SINPE MOVIL Almuerzo"]
    assert client.get("/api/transactions?category_ids=abc").status_code == 422

    r = client.post("/api/categorization-rules", json={"match_type": "starts_with", "value": "SINPE MOVIL",
                                                        "category_id": cat["id"]})
    assert r.status_code in (200, 201), r.text
    assert client.post("/api/maintenance/recategorize").json()["updated"] == 1
    assert [t["commerce_name"] for t in rows("category_ids=none")] == ["CAFE PRUEBA"]
    assert [t["commerce_name"] for t in rows(f"category_ids=none,{cat['id']}")] != []


def test_always_for_this_merchant_makes_one_rule_and_fixes_earlier_ones(client):
    from backend import models
    from backend.database import SessionLocal
    food = client.post("/api/categories", json={"name": "Food", "category_type": "expense"}).json()
    fun = client.post("/api/categories", json={"name": "Fun", "category_type": "expense"}).json()
    # A broad rule that would otherwise win for this merchant.
    client.post("/api/categorization-rules", json={"match_type": "starts_with", "value": "CAFE", "category_id": fun["id"]})
    db = SessionLocal()
    try:
        ids = []
        for day, name in [(1, "CAFE PRUEBA"), (2, " cafe prueba "), (3, "CAFE OTRO")]:
            t = models.Transaction(date=date(2026, 10, day), amount=1000, currency="CRC",
                                   commerce_name=name, transaction_type="purchase")
            db.add(t); db.flush(); ids.append(t.id)
        pay = models.Transaction(date=date(2026, 10, 4), amount=1000, currency="CRC",
                                 commerce_name="CAFE PRUEBA", transaction_type="payment")
        db.add(pay); db.commit(); pay_id = pay.id
    finally:
        db.close()

    client.put(f"/api/transactions/{ids[0]}", json={"category_id": food["id"]})        # "just this one"
    r = client.post(f"/api/transactions/{ids[0]}/remember-category", json={"category_id": food["id"]})
    assert r.status_code == 200, r.text
    assert r.json()["updated"] == 1 and r.json()["merchant"] == "CAFE PRUEBA"           # the earlier " cafe prueba "
    # Asking again with another category updates the same rule, never a second one.
    client.post(f"/api/transactions/{ids[0]}/remember-category", json={"category_id": fun["id"]})
    client.post(f"/api/transactions/{ids[0]}/remember-category", json={"category_id": food["id"]})
    rules = [x for x in client.get("/api/categorization-rules").json() if x["value"].upper() == "CAFE PRUEBA"]
    assert len(rules) == 1 and rules[0]["match_type"] == "exact" and rules[0]["category_id"] == food["id"]

    db = SessionLocal()
    try:
        from backend import crud
        got = {t.id: t.category_id for t in db.query(models.Transaction).all()}
        assert got[ids[0]] == got[ids[1]] == food["id"] and got[ids[2]] is None and got[pay_id] is None
        assert crud.match_category_rule(db, "CAFE PRUEBA") == food["id"]                  # beats the broad rule
        assert crud.match_category_rule(db, "CAFE OTRO") == fun["id"]
    finally:
        db.close()
    assert client.post(f"/api/transactions/{pay_id}/remember-category", json={"category_id": food["id"]}).status_code == 400
    assert client.post(f"/api/transactions/{ids[0]}/remember-category", json={"category_id": 9999}).status_code == 404


def test_a_deleted_gmail_transaction_is_not_synced_again(client):
    """A card hold later charged for real: deleting the hold must survive the next sync."""
    from decimal import Decimal as D
    from types import SimpleNamespace
    from backend import manage, models
    from backend.database import SessionLocal
    from backend.sync import TransactionSyncer

    hold = {"gmail_message_id": "msg-hold-1", "date": date(2026, 11, 29), "amount": D("400.00"),
            "currency": "USD", "commerce_name": "SHOE STORE ONLINE", "transaction_type": "purchase"}
    db = SessionLocal()
    try:
        syncer = TransactionSyncer.__new__(TransactionSyncer)     # no Gmail connection needed
        syncer.db = db
        assert syncer.save_transaction(dict(hold)) is True
        txn_id = db.query(models.Transaction.id).filter_by(gmail_message_id="msg-hold-1").scalar()
    finally:
        db.close()

    assert client.delete(f"/api/transactions/{txn_id}").status_code == 204
    db = SessionLocal()
    try:
        syncer = TransactionSyncer.__new__(TransactionSyncer)
        syncer.db = db
        assert syncer.save_transaction(dict(hold)) is False                # stays deleted
        assert db.query(models.Transaction).filter_by(gmail_message_id="msg-hold-1").count() == 0
    finally:
        db.close()

    manage.cmd_delete_all(SimpleNamespace(yes=True))                      # starting over forgets it
    db = SessionLocal()
    try:
        syncer = TransactionSyncer.__new__(TransactionSyncer)
        syncer.db = db
        assert syncer.save_transaction(dict(hold)) is True
    finally:
        db.close()


def test_a_reversal_is_asked_about_never_applied_on_its_own(client):
    from decimal import Decimal as D
    from backend import models
    from backend.database import SessionLocal
    from backend.email_parser import EmailParser
    from backend.sync import TransactionSyncer

    card = client.post("/api/cards", json={"name": "Test Card", "last_four": "5555", "card_type": "credit"}).json()
    body = ("Hola ¡Tu reversión fue realizada con éxito! Comercio | SHOE STORE ONLINE | "
            "Fecha/hora | 02 dic 2026 / 18:14 | Número de tarjeta | ****-****-****-5555 | Monto | * USD: 50.00 *")
    parsed = EmailParser().parse_email(body, {"Subject": "Tu reversión fue procesada ¡Revisá tu comprobante!"})
    assert parsed and parsed["is_reversal"] is True and parsed["amount"] == 50.0

    db = SessionLocal()
    try:
        db.add(models.Transaction(date=date(2026, 12, 2), amount=D("50.00"), currency="USD", card_id=card["id"],
                                  commerce_name="SHOE STORE", transaction_type="purchase", gmail_message_id="buy-1"))
        db.commit()
        syncer = TransactionSyncer.__new__(TransactionSyncer)
        syncer.db = db
        for _ in range(2):                                                  # a re-sync asks only once
            assert syncer.save_transaction({**parsed, "gmail_message_id": "rev-1"}) is False
        assert db.query(models.Transaction).count() == 1                   # nothing removed by itself
        buy_id = db.query(models.Transaction.id).scalar()
    finally:
        db.close()

    [rev] = client.get("/api/transactions/review").json()["reversals"]
    assert rev["amount"] == "50.00" and rev["candidate"]["id"] == buy_id
    assert client.post(f"/api/reversals/{rev['id']}/apply", json={"transaction_id": buy_id}).status_code == 200
    assert client.get("/api/transactions/review").json() == {"suspected_holds": [], "resurfaced": [], "reversals": []}
    db = SessionLocal()
    try:
        assert db.query(models.Transaction).count() == 0
        syncer = TransactionSyncer.__new__(TransactionSyncer)
        syncer.db = db
        assert syncer.transaction_exists("buy-1") is True                  # not re-added, not asked again
    finally:
        db.close()
    assert client.get("/api/transactions/review").json()["resurfaced"] == []



def _purchase(db, day, amount, name, card_id, currency="USD", key=None):
    from decimal import Decimal as D
    from backend import models
    t = models.Transaction(date=day, amount=D(amount), currency=currency, commerce_name=name,
                           card_id=card_id, transaction_type="purchase", gmail_message_id=key)
    db.add(t); db.flush()
    return t.id


def test_a_hold_charged_for_real_later_is_asked_about_but_habits_are_not(client):
    from datetime import timedelta
    from backend.database import SessionLocal
    card = client.post("/api/cards", json={"name": "Test Card", "last_four": "5555"}).json()["id"]
    d0 = date.today() - timedelta(days=6)
    db = SessionLocal()
    try:
        hold = _purchase(db, d0, "400.00", "SHOE STORE", card)
        _purchase(db, d0 + timedelta(days=3), "90.00", "SHOE STORE", card)
        _purchase(db, d0 + timedelta(days=3), "290.00", "SHOE STORE", card)
        # Uber every few days: same merchant and amounts, but a habit - never a "hold".
        for k in range(5):
            _purchase(db, d0 - timedelta(days=20) + timedelta(days=4 * k), "8.30", "UBER", card)
        # A cash withdrawal repeated a week later: money moved, not a hold.
        _purchase(db, d0, "18000", "Retiro sin tarjeta - SUC 2", None, currency="CRC")
        _purchase(db, d0 + timedelta(days=7), "18000", "Retiro sin tarjeta - SUC 2", None, currency="CRC")
        db.commit()
    finally:
        db.close()

    review = client.get("/api/transactions/review").json()
    assert [h["hold"]["id"] for h in review["suspected_holds"]] == [hold]
    assert review["suspected_holds"][0]["charges_total"] == "380.00"

    assert client.post(f"/api/transactions/{hold}/not-a-hold").status_code == 200
    assert client.get("/api/transactions/review").json()["suspected_holds"] == []


def test_a_deleted_one_found_again_asks_and_can_come_back(client):
    from backend import models
    from backend.database import SessionLocal
    from backend.sync import TransactionSyncer
    card = client.post("/api/cards", json={"name": "Test Card", "last_four": "5555"}).json()["id"]
    db = SessionLocal()
    try:
        tid = _purchase(db, date(2026, 11, 29), "400.00", "SHOE STORE", card, key="msg-9")
        db.commit()
    finally:
        db.close()
    assert client.delete(f"/api/transactions/{tid}").status_code == 204
    assert client.get("/api/transactions/review").json()["resurfaced"] == []     # not asked until found again

    db = SessionLocal()
    try:
        syncer = TransactionSyncer.__new__(TransactionSyncer)
        syncer.db = db
        assert syncer.transaction_exists("msg-9") is True                       # skipped by the sync...
    finally:
        db.close()
    [again] = client.get("/api/transactions/review").json()["resurfaced"]      # ...and asked about
    assert (again["commerce_name"], again["amount"], again["card_name"]) == ("SHOE STORE", "400.00", "Test Card")

    r = client.post(f"/api/deleted-transactions/{again['id']}/restore")
    assert r.status_code == 200
    db = SessionLocal()
    try:
        back = db.get(models.Transaction, r.json()["id"])
        assert (back.gmail_message_id, back.card_id, str(back.amount)) == ("msg-9", card, "400.00")
        assert db.query(models.DeletedSource).count() == 0
    finally:
        db.close()

    # Deleted again and "keep it deleted": the sync skips it and never asks again.
    client.delete(f"/api/transactions/{r.json()['id']}")
    db = SessionLocal()
    try:
        syncer = TransactionSyncer.__new__(TransactionSyncer)
        syncer.db = db
        row = db.query(models.DeletedSource).one()
        client.post(f"/api/deleted-transactions/{row.id}/keep-deleted")
        assert syncer.transaction_exists("msg-9") is True
    finally:
        db.close()
    assert client.get("/api/transactions/review").json()["resurfaced"] == []


def test_one_kind_of_uncategorized(client):
    """An old real "Uncategorized" category is emptied into "no category" and removed, and
    the sync leaves purchases with no rule without a category - one option, one count."""
    from backend import database, models
    from backend.database import SessionLocal
    from backend.sync import TransactionSyncer
    fallback = client.post("/api/categories", json={"name": "Uncategorized", "category_type": "expense"}).json()
    db = SessionLocal()
    try:
        _purchase(db, date(2026, 11, 19), "300.00", "TRAVEL SITE", None)
        db.query(models.Transaction).update({"category_id": fallback["id"]})
        db.commit()
    finally:
        db.close()
    database._add_missing_columns()
    db = SessionLocal()
    try:
        assert db.query(models.Transaction).one().category_id is None
        assert db.get(models.Category, fallback["id"]) is None
        syncer = TransactionSyncer.__new__(TransactionSyncer)
        syncer.db = db
        assert syncer.find_or_create_category("SOMEWHERE NEW") is None
        assert db.query(models.Category).filter_by(name="Uncategorized").count() == 0
    finally:
        db.close()
    assert client.get("/api/analytics/dashboard-summary").json()["uncategorized_count"] == 1
    db = SessionLocal()
    try:
        db.query(models.Transaction).update({"excluded": True})     # someone else's: needs no category
        db.commit()
    finally:
        db.close()
    assert client.get("/api/analytics/dashboard-summary").json()["uncategorized_count"] == 0
