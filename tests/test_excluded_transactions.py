"""Excluding a charge from spending (e.g. a card lent to family).

An excluded purchase stays in the transaction list but must not count toward
spending totals, card totals or category analytics. Toggling it back restores it.
"""
import uuid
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
