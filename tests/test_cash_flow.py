"""What really leaves the month: card payments beyond the purchases they cover (old
debt) count against "left to spend", and money owed to the person ("to collect") is
shown but not counted until it arrives."""
from datetime import date
from decimal import Decimal

from backend import models, payoff
from backend.database import SessionLocal


def _setup(client):
    card = client.post("/api/cards", json={"name": "AMEX", "card_type": "credit", "cutoff_day": 18}).json()

    def txn(day, amount, kind="purchase", name="Shop", currency="CRC"):
        r = client.post("/api/transactions", json={
            "date": day, "amount": amount, "currency": currency, "commerce_name": name,
            "transaction_type": kind, "card_id": card["id"]})
        assert r.status_code == 201, r.text

    db = SessionLocal()
    db.add(models.Statement(card_id=card["id"], bank="BAC", account_last4="1234", period="2025-11",
                            cut_date=date(2025, 11, 18)))
    db.commit()
    db.close()
    txn("2025-10-25", "100000")            # in the statement's cycle: already counted as spending
    txn("2025-11-10", "50", currency="USD")
    return card, txn


def test_payment_beyond_the_cycle_purchases_is_old_debt(client):
    card, txn = _setup(client)
    txn("2025-12-03", "300000", kind="payment")
    txn("2025-12-03", "80", kind="payment", currency="USD")
    txn("2025-12-03", "5000", kind="payment", name="Redención de puntos (MILLAS)")   # not the person's money
    db = SessionLocal()
    try:
        line = payoff.get_paid_down_in_month(db, date(2025, 12, 1), date(2025, 12, 31), Decimal(500))[card["id"]]
    finally:
        db.close()
    assert line.source == "paid"
    assert (line.payment_crc, line.spend_crc) == (Decimal("300000.00"), Decimal("100000.00"))
    assert (line.payment_usd, line.spend_usd) == (Decimal("80.00"), Decimal("50.00"))
    assert line.amount == Decimal("215000.00")        # 200,000 + $30 x 500


def test_payment_split_across_months_counts_each_part_once(client):
    card, txn = _setup(client)
    txn("2025-11-25", "150000", kind="payment")       # covers the purchases + 50,000 old debt
    txn("2025-12-02", "120000", kind="payment")       # all old debt
    db = SessionLocal()
    try:
        nov = payoff.get_paid_down_in_month(db, date(2025, 11, 1), date(2025, 11, 30), Decimal(500))
        dec = payoff.get_paid_down_in_month(db, date(2025, 12, 1), date(2025, 12, 31), Decimal(500))
    finally:
        db.close()
    assert nov[card["id"]].amount == Decimal("50000.00")
    assert dec[card["id"]].amount == Decimal("120000.00")


def test_paying_just_the_purchases_is_not_debt(client):
    card, txn = _setup(client)
    txn("2025-12-03", "100000", kind="payment")
    db = SessionLocal()
    try:
        assert payoff.get_paid_down_in_month(db, date(2025, 12, 1), date(2025, 12, 31), Decimal(500)) == {}
    finally:
        db.close()


def test_overview_subtracts_what_was_really_paid(client):
    card, txn = _setup(client)
    txn("2025-12-03", "300000", kind="payment")
    o = client.get("/api/budgets?month=2025-12").json()
    [line] = o["debt_lines"]
    assert line["source"] == "paid" and float(o["total_debt"]) == 200000


def test_money_owed_is_shown_but_not_counted_until_received(client):
    client.post("/api/income", json={"date": "2025-12-01", "amount": "1000000", "currency": "CRC"})
    owed = client.post("/api/income", json={"date": "2025-12-02", "amount": "600000", "currency": "CRC",
                                            "description": "Préstamo a un amigo", "pending": True}).json()
    assert owed["pending"] is True
    o = client.get("/api/budgets?month=2025-12").json()
    assert float(o["income_received"]) == 1000000
    assert float(o["pending_income_crc"]) == 600000 and o["pending_income"][0]["description"] == "Préstamo a un amigo"

    r = client.post(f"/api/income/{owed['id']}/received")
    assert r.status_code == 200 and r.json()["pending"] is False
    assert r.json()["date"] == date.today().isoformat()
    o = client.get(f"/api/budgets?month={date.today():%Y-%m}").json()
    assert o["pending_income"] == [] and any(e["id"] == owed["id"] for e in o["income_entries"])


def test_recurring_payments_and_tasa_cero_view(client):
    assert client.get("/installments").status_code == 200          # Cards > Tasa Cero tab
    r = client.post("/api/subscriptions", json={"name": "Claro", "amount": "15000", "currency": "CRC", "billing_day": 3})
    assert r.status_code == 201, r.text
    sub = r.json()
    client.put(f"/api/subscriptions/{sub['id']}", json={"is_active": False})
    listed = client.get("/api/subscriptions?active_only=false").json()
    assert [s["is_active"] for s in listed] == [False]


def test_extra_income_covers_debt_before_budgets_shrink(client):
    client.put("/api/budget-settings", json={"expected_monthly_income": "1000000", "cards_by_cycle": False})
    cat = client.post("/api/categories", json={"name": "Rests", "category_type": "expense"}).json()
    assert client.put("/api/budgets", json={"category_id": cat["id"], "percentage": "10"}).status_code == 200
    card, txn = _setup(client)
    client.post("/api/income", json={"date": "2025-12-01", "amount": "1000000", "currency": "CRC"})
    client.post("/api/income", json={"date": "2025-12-02", "amount": "500000", "currency": "CRC",
                                     "description": "Aguinaldo"})
    txn("2025-12-03", "400000", kind="payment")        # 300,000 of old debt (100,000 were purchases)
    o = client.get("/api/budgets?month=2025-12").json()
    assert float(o["budget_base"]) == 1000000 and float(o["extra_income"]) == 500000
    assert float(o["debt_from_extra"]) == 300000 and float(o["debt_from_budgets"]) == 0
    line = next(l for l in o["lines"] if l["category_id"] == cat["id"])
    assert float(line["amount"]) == 100000 and float(line["adjusted_amount"]) == 100000   # 10% of regular, not cut


def test_charges_for_someone_else_still_have_to_be_paid(client):
    client.put("/api/budget-settings", json={"cards_by_cycle": False})
    card = client.post("/api/cards", json={"name": "Emerald", "card_type": "credit"}).json()
    r = client.post("/api/transactions", json={"date": "2025-12-05", "amount": "600000", "currency": "CRC",
                                               "commerce_name": "AEROLINEA", "transaction_type": "purchase",
                                               "card_id": card["id"]}).json()
    client.put(f"/api/transactions/{r['id']}", json={"excluded": True})
    o = client.get("/api/budgets?month=2025-12").json()
    assert float(o["others_to_pay"]) == 600000
    assert float(o["unbudgeted_spent"]) + float(o["total_spent"]) == 0     # not the person's spending


def test_extra_income_does_not_replace_the_expected_salary(client):
    client.put("/api/budget-settings", json={"expected_monthly_income": "1500000"})
    client.post("/api/income", json={"date": "2025-12-04", "amount": "2000000", "currency": "CRC",
                                     "description": "Aguinaldo", "is_extra": True})
    o = client.get("/api/budgets?month=2025-12").json()
    # salary still expected (1.5M) + aguinaldo on top
    assert float(o["income_base"]) == 3500000 and float(o["budget_base"]) == 1500000
    assert float(o["extra_received"]) == 2000000 and float(o["regular_received"]) == 0
    client.post("/api/income", json={"date": "2025-12-15", "amount": "800000", "currency": "CRC"})
    o = client.get("/api/budgets?month=2025-12").json()
    assert float(o["income_base"]) == 3500000          # half the salary arrived: still 1.5M expected
