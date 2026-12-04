"""Budgets by credit-card billing cycle: month M counts the cycle that cuts in M
(paid early in M+1); debit/cash and cards without a cut day stay by calendar month."""
import uuid
from datetime import date

from backend import budgets


def uid():
    return uuid.uuid4().hex[:8].upper()


def test_card_cycle_windows():
    assert budgets.card_cycle(18, date(2026, 12, 1)) == (date(2026, 11, 19), date(2026, 12, 18))
    assert budgets.card_cycle(18, date(2026, 1, 1)) == (date(2025, 12, 19), date(2026, 1, 18))
    # a cut on the 31st is clamped to short months
    assert budgets.card_cycle(31, date(2026, 3, 1)) == (date(2026, 3, 1), date(2026, 3, 31))
    assert budgets.card_cycle(31, date(2026, 4, 1)) == (date(2026, 4, 1), date(2026, 4, 30))
    assert budgets._due_after(date(2026, 12, 18), 4) == date(2027, 1, 4)
    assert budgets._due_after(date(2026, 12, 18), 28) == date(2026, 12, 28)
    assert budgets._due_after(date(2026, 12, 18), None) is None


def test_overview_counts_cards_by_cycle(client):
    cat = client.post("/api/categories", json={"name": f"Cat-{uid()}", "category_type": "expense"}).json()
    card = client.post("/api/cards", json={"name": f"Card-{uid()}", "card_type": "credit",
                                           "cutoff_day": 18, "payment_due_day": 4}).json()

    def buy(day, amount, card_id=card["id"]):
        r = client.post("/api/transactions", json={
            "date": day, "amount": amount, "currency": "CRC", "commerce_name": f"Shop-{uid()}",
            "transaction_type": "purchase", "card_id": card_id, "category_id": cat["id"]})
        assert r.status_code == 201, r.text

    buy("2031-11-10", "1")      # previous cycle (paid in December)
    buy("2031-11-25", "10")     # this cycle, though dated in November
    buy("2031-12-18", "100")    # cut day: still this cycle
    buy("2031-12-20", "1000")   # next cycle (January's)
    buy("2031-12-05", "5", card_id=None)  # no card: calendar month

    def spent_in(o):
        return sum(float(l["spent"]) for l in o["lines"] if l["category_id"] == cat["id"]) + 0

    client.put("/api/budget-settings", json={"cards_by_cycle": True})
    o = client.get("/api/budgets?month=2031-12").json()
    cycle = next(c for c in o["card_cycles"] if c["card_id"] == card["id"])
    assert (cycle["start"], cycle["end"], cycle["due_date"]) == ("2031-11-19", "2031-12-18", "2032-01-04")
    assert float(cycle["spent"]) == 110
    assert float(o["spent_by_month"]) >= 5
    unbudgeted = float(o["unbudgeted_spent"])

    client.put("/api/budget-settings", json={"cards_by_cycle": False})
    o2 = client.get("/api/budgets?month=2031-12").json()
    assert o2["card_cycles"] == [] and o2["settings"]["cards_by_cycle"] is False
    # calendar month: 100 + 1000 + 5 instead of 10 + 100 + 5
    assert float(o2["unbudgeted_spent"]) - unbudgeted == 1105 - 115
    client.put("/api/budget-settings", json={"cards_by_cycle": True})
