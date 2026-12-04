"""Statement PDF import: parsing, cross-checks, storage, and graceful failure."""
import json
from decimal import Decimal

import pytest

from backend import statement_parser as sp
from statement_fixtures import make_pdf, statement_text


def test_parses_one_account():
    [st] = sp.parse_text(statement_text())
    assert (st.bank, st.account_last4, st.period) == ("BAC", "1111", "2026-09")
    assert st.card_last4s == ["1112"]
    assert str(st.cut_date) == "2026-09-18" and str(st.cash_due_date) == "2026-10-03"
    crc, usd = st.amounts["CRC"], st.amounts["USD"]
    assert crc["closing_balance"] == Decimal("3500.00") and usd["closing_balance"] == Decimal("41.00")
    assert crc["min_payment"] == Decimal("1000.00") and crc["cash_payment"] == Decimal("3300.00")
    assert crc["interest_charged"] == Decimal("200.00")      # reversal of an earlier cycle is not counted
    assert crc["voluntary_total"] == Decimal("120.00")
    assert crc["apr"] == Decimal("35.88") and usd["apr"] == Decimal("29.64")
    assert st.points_assigned == Decimal("1234.50")
    [fl] = st.financing_lines
    assert (fl.installment_number, fl.installments_total, fl.installment_amount) == (3, 6, Decimal("50.00"))
    assert st.status == "ok" and st.warnings == []


def test_parses_two_accounts_in_one_pdf():
    sts = sp.parse_text(statement_text(sections=2))
    assert [s.account_last4 for s in sts] == ["1111", "2221"]
    assert all(s.brand == "AMERICAN EXPRESS" for s in sts)


def test_bac_reads_each_purchase_line():
    [st] = sp.parse_text(statement_text())
    assert [(str(m.date), m.merchant, m.currency, m.amount, m.kind, m.card_last4) for m in st.movements] == [
        ("2026-08-18", "SUPERMERCADO UNO SAN JOSE", "CRC", Decimal("1000.00"), "purchase", "1112"),
        ("2026-08-21", "TIENDA DOS SAN JOSE", "CRC", Decimal("2500.00"), "purchase", "1112"),
        ("2026-08-22", "DEVOLUCION TIENDA DOS", "CRC", Decimal("-200.00"), "purchase", "1112"),   # a refund
        ("2026-08-22", "STREAMING SERVICE", "USD", Decimal("40.00"), "purchase", "1112"),
    ]
    assert st.status == "ok"


def test_bac_upload_adds_purchases_once_and_skips_ones_the_app_has(client):
    # From Gmail (or typed by hand): the supermarket purchase, alerted a day after the
    # statement's date; and a same-amount purchase too far away to be the same one.
    card = client.post("/api/cards", json={"name": "Test Amex", "last_four": "1112", "color": "#112233"}).json()
    for day in ("2026-08-19", "2026-08-28"):
        _tx(client, card["id"], date=day, amount="1000", commerce_name="SUPER UNO")
    pdf = make_pdf(statement_text())
    r = client.post("/api/statements/upload", files={"file": ("s.pdf", pdf, "application/pdf")})
    assert r.status_code == 200, r.text
    assert r.json()["transactions_added"] == 3
    again = client.post("/api/statements/upload", files={"file": ("s.pdf", pdf, "application/pdf")}).json()
    assert again["transactions_added"] == 0
    names = sorted(t["commerce_name"] for t in client.get("/api/transactions", params={"limit": 50}).json()["transactions"])
    assert names == ["DEVOLUCION TIENDA DOS", "STREAMING SERVICE", "SUPER UNO", "SUPER UNO", "TIENDA DOS SAN JOSE"]


def test_purchase_total_mismatch_is_flagged_not_trusted():
    [st] = sp.parse_text(statement_text(purchases_crc="9,999.00"))
    assert st.status == "needs_review"
    assert any("purchase lines add up" in w for w in st.warnings)


def test_balance_that_doesnt_add_up_is_flagged():
    [st] = sp.parse_text(statement_text(closing_crc="1.00"))
    assert st.status == "needs_review"
    assert any("closing balance" in w for w in st.warnings)


def test_reordered_and_renamed_layout_is_flagged_rather_than_misread():
    text = statement_text().replace("Saldo al corte", "Balance final").replace("Fecha de corte", "Cierre")
    [st] = sp.parse_text(text)
    assert st.status == "needs_review"
    assert any("closing balance" in w for w in st.warnings) and any("cut date" in w for w in st.warnings)


def test_not_a_statement():
    with pytest.raises(sp.StatementError):
        sp.parse_text("hello world, this is a grocery list " * 10)
    with pytest.raises(sp.StatementError):
        sp.extract_text(b"not a pdf at all")


def test_upload_stores_and_links_card(client):
    card = client.post("/api/cards", json={"name": "Test Amex", "last_four": "1112", "color": "#112233"}).json()
    r = client.post("/api/statements/upload", files={"file": ("s.pdf", make_pdf(statement_text()), "application/pdf")})
    assert r.status_code == 200, r.text
    [row] = r.json()["statements"]
    assert row["card_id"] == card["id"] and row["card_name"] == "Test Amex"
    assert row["status"] == "ok" and row["closing_balance_crc"] == "3500.00"
    assert row["payments_crc"] == "500.00"          # stored positive
    assert row["financing_lines"][0]["installments_total"] == 6

    # Re-uploading the same month updates it instead of duplicating.
    client.post("/api/statements/upload", files={"file": ("s.pdf", make_pdf(statement_text()), "application/pdf")})
    assert len(client.get("/api/statements").json()) == 1


def test_upload_without_matching_card_creates_it(client):
    pdf = make_pdf(statement_text())
    [row] = client.post("/api/statements/upload", files={"file": ("s.pdf", pdf, "application/pdf")}).json()["statements"]
    assert row["card_name"] == "BAC AMERICAN EXPRESS" and row["status"] == "ok"
    [card] = client.get("/api/cards").json()
    assert card["last_four"] == "1112" and card["bank"] == "BAC" and card["cutoff_day"] == 18

    client.post("/api/statements/upload", files={"file": ("s.pdf", pdf, "application/pdf")})
    assert len(client.get("/api/cards").json()) == 1


def test_reparse_warns_when_card_was_deleted(client, ):
    from backend import models
    from backend.database import SessionLocal
    pdf = make_pdf(statement_text())
    client.post("/api/statements/upload", files={"file": ("s.pdf", pdf, "application/pdf")})
    db = SessionLocal()
    try:
        db.query(models.Statement).update({"card_id": None})
        db.query(models.Card).delete()
        db.commit()
    finally:
        db.close()
    [again] = client.post("/api/statements/reparse").json()
    assert again["card_id"] is None and any("No card in the app matches" in w for w in again["warnings"])


def test_upload_rejects_garbage(client):
    r = client.post("/api/statements/upload", files={"file": ("x.pdf", b"nope", "application/pdf")})
    assert r.status_code == 422


def test_cost_of_debt_empty_then_from_statement(client):
    assert client.get("/api/analytics/cost-of-debt").json()["has_data"] is False

    client.post("/api/statements/upload", files={"file": ("s.pdf", make_pdf(statement_text()), "application/pdf")})
    d = client.get("/api/analytics/cost-of-debt").json()
    rate = float(d["usd_to_crc_rate"])
    assert d["has_data"] and d["period"] == "2026-09"
    # fixture: closing 3,500 CRC + 41 USD; interest 200 CRC + 1 USD; insurance 120 CRC
    assert float(d["total_debt_crc"]) == pytest.approx(3500 + 41 * rate)
    assert float(d["interest_crc"]) == pytest.approx(200 + 1 * rate)
    assert float(d["monthly_cost_crc"]) == pytest.approx(200 + rate + 120)
    assert float(d["yearly_cost_crc"]) == pytest.approx(12 * float(d["monthly_cost_crc"]))
    assert d["highest_rate_currency"] == "CRC"            # 35.88% vs 29.64%
    # 3 of 6 installments of $50 are still to come
    assert float(d["future_installments_crc"]) == pytest.approx(3 * 50 * rate)
    assert len(d["history"]) == 1


def test_due_soon_and_mark_paid(client):
    from datetime import date, timedelta
    from backend import statements
    from backend.database import SessionLocal

    client.post("/api/cards", json={"name": "Test Amex", "last_four": "1112", "color": "#112233"})
    [row] = client.post("/api/statements/upload", files={"file": ("s.pdf", make_pdf(statement_text()), "application/pdf")}).json()["statements"]
    due = date(2026, 10, 3)                                   # the fixture's pay-in-full date
    db = SessionLocal()
    try:
        assert statements.due_soon(db, today=due - timedelta(days=10)) == []          # not yet
        [d] = statements.due_soon(db, today=due - timedelta(days=2))
        assert d["days_left"] == 2 and d["card_name"] == "Test Amex"
        [late] = statements.due_soon(db, today=due + timedelta(days=3))                # overdue stays until paid
        assert late["days_left"] == -3
    finally:
        db.close()

    paid = client.post(f"/api/statements/{row['id']}/paid", json={"paid": True}).json()
    assert paid["paid_on"] is not None
    db = SessionLocal()
    try:
        assert statements.due_soon(db, today=due) == []
    finally:
        db.close()
    assert client.post(f"/api/statements/{row['id']}/paid", json={"paid": False}).json()["paid_on"] is None
    assert client.post("/api/statements/9999/paid", json={"paid": True}).status_code == 404


def test_payoff_plan_offers_latest_statement_numbers(client):
    card = client.post("/api/cards", json={"name": "Test Amex", "last_four": "1112", "color": "#112233"}).json()
    assert client.get(f"/api/cards/{card['id']}/payoff-plan").json()["statement"] is None
    client.post("/api/statements/upload", files={"file": ("s.pdf", make_pdf(statement_text()), "application/pdf")})
    snap = client.get(f"/api/cards/{card['id']}/payoff-plan").json()["statement"]
    assert snap["period"] == "2026-09" and snap["cut_date"] == "2026-09-18"
    assert snap["balance_crc"] == "3500.00" and snap["balance_usd"] == "41.00"
    assert float(snap["annual_rate_crc"]) == 35.88 and snap["min_payment_crc"] == "1000.00"


def _upload_with_card(client):
    card = client.post("/api/cards", json={"name": "Test Amex", "last_four": "1112", "color": "#112233"}).json()
    client.post("/api/statements/upload", files={"file": ("s.pdf", make_pdf(statement_text()), "application/pdf")})
    return card


def test_logged_payments_update_position_status_and_debt(client):
    card = _upload_with_card(client)
    [pos] = client.get("/api/debt/positions").json()
    # fixture: closing 3,500 CRC / 41 USD, minimum 1,000 / 6, pay-in-full 3,300 / 40
    assert pos["status"] == "unpaid" and float(pos["balance_now_crc"]) == 3500
    debt_before = float(client.get("/api/analytics/cost-of-debt").json()["total_debt_crc"])

    # a payment dated before the statement was cut is already inside its balance
    client.post("/api/payments", json={"card_id": card["id"], "amount": "999", "currency": "CRC", "date": "2026-09-10"})
    assert float(client.get("/api/debt/positions").json()[0]["payments_since_crc"]) == 0

    client.post("/api/payments", json={"card_id": card["id"], "amount": "1000", "currency": "CRC", "date": "2026-09-25"})
    client.post("/api/payments", json={"card_id": card["id"], "amount": "6", "currency": "USD", "date": "2026-09-25"})
    pos = client.get("/api/debt/positions").json()[0]
    assert pos["status"] == "minimum_paid"
    assert float(pos["balance_now_crc"]) == 2500 and float(pos["balance_now_usd"]) == 35
    assert float(pos["remaining_cash_crc"]) == 2300 and float(pos["remaining_min_crc"]) == 0

    d = client.get("/api/analytics/cost-of-debt").json()
    assert float(d["total_debt_crc"]) < debt_before
    # a month of interest on the statement part still unpaid (pay-in-full 3,300 / 40
    # less 1,000 / 6 paid): 2,300 CRC @35.88% + 34 USD @29.64%, /12
    assert float(d["projected_interest_crc"]) == pytest.approx(
        (2300 * 0.3588 + 34 * float(d["usd_to_crc_rate"]) * 0.2964) / 12, rel=1e-4)
    # if the next statement weren't paid in full: everything owed now
    assert float(d["interest_at_risk_crc"]) == pytest.approx(
        (2500 * 0.3588 + 35 * float(d["usd_to_crc_rate"]) * 0.2964) / 12, rel=1e-4)
    assert float(d["paid_since_crc"]) > 0 and float(d["statement_debt_crc"]) == pytest.approx(debt_before)

    client.post("/api/payments", json={"card_id": card["id"], "amount": "2300", "currency": "CRC", "date": "2026-10-01"})
    client.post("/api/payments", json={"card_id": card["id"], "amount": "34", "currency": "USD", "date": "2026-10-01"})
    assert client.get("/api/debt/positions").json()[0]["status"] == "paid"
    # paid in full: no more interest on it
    assert float(client.get("/api/analytics/cost-of-debt").json()["projected_interest_crc"]) == 0

    # the payoff planner starts from the balance after those payments
    snap = client.get(f"/api/cards/{card['id']}/payoff-plan").json()["statement"]
    assert float(snap["balance_crc"]) == 200 and snap["as_of"] != snap["cut_date"]


def test_payment_validation_and_delete(client):
    card = _upload_with_card(client)
    bad = client.post("/api/payments", json={"card_id": card["id"], "amount": "0", "currency": "CRC", "date": "2026-10-01"})
    assert bad.status_code == 422
    assert client.post("/api/payments", json={"card_id": card["id"], "amount": "5", "currency": "EUR", "date": "2026-10-01"}).status_code == 400
    assert client.post("/api/payments", json={"card_id": 9999, "amount": "5", "currency": "CRC", "date": "2026-10-01"}).status_code == 404

    made = client.post("/api/payments", json={"card_id": card["id"], "amount": "50", "currency": "CRC", "date": "2026-10-01"}).json()
    assert made["logged_by_hand"] is True and made["card_name"] == "Test Amex"
    assert [p["id"] for p in client.get("/api/payments").json()] == [made["id"]]
    assert client.delete(f"/api/payments/{made['id']}").status_code == 200
    assert client.get("/api/payments").json() == []
    assert client.delete(f"/api/payments/{made['id']}").status_code == 404


def test_bank_email_payment_is_not_double_counted(client):
    from datetime import date
    from decimal import Decimal
    from backend import debt
    from backend.database import SessionLocal
    card = _upload_with_card(client)
    client.post("/api/payments", json={"card_id": card["id"], "amount": "1000", "currency": "CRC", "date": "2026-09-25"})
    db = SessionLocal()
    try:
        assert debt.manual_payment_exists(db, card["id"], "CRC", Decimal("1000"), date(2026, 9, 27))      # within 3 days
        assert not debt.manual_payment_exists(db, card["id"], "CRC", Decimal("1000"), date(2026, 10, 5))  # too far
        assert not debt.manual_payment_exists(db, card["id"], "CRC", Decimal("1001"), date(2026, 9, 25))
        assert not debt.manual_payment_exists(db, card["id"], "USD", Decimal("1000"), date(2026, 9, 25))
    finally:
        db.close()


def _tx(client, card_id, **kw):
    body = {"card_id": card_id, "currency": "CRC", "transaction_type": "purchase"}
    body.update(kw)
    r = client.post("/api/transactions", json=body)
    assert r.status_code == 201, r.text


def test_points_redemption_is_not_a_payment(client):
    card = _upload_with_card(client)
    _tx(client, card["id"], date="2026-09-26", amount="500", transaction_type="payment",
        commerce_name="Redención de puntos (TEST PLAN)")
    client.post("/api/payments", json={"card_id": card["id"], "amount": "1000", "currency": "CRC", "date": "2026-09-29"})
    pos = client.get("/api/debt/positions").json()[0]
    assert float(pos["payments_since_crc"]) == 1000           # only the real payment
    assert float(pos["rewards_since_crc"]) == 500             # shown separately
    assert float(pos["remaining_cash_crc"]) == 2300           # 3,300 pay-in-full - 1,000 (the bank's figure)


def test_cut_day_purchases_only_count_when_the_statement_lacks_them(client):
    card = _upload_with_card(client)
    cut = "2026-09-18"
    _tx(client, card["id"], date=cut, amount="1000", commerce_name="SUPERMERCADO UNO")   # on the statement
    _tx(client, card["id"], date=cut, amount="777", commerce_name="LATE NIGHT SHOP")     # not on it: next statement
    _tx(client, card["id"], date=cut, amount="40", currency="USD", commerce_name="STREAMING SERVICE")  # on it
    _tx(client, card["id"], date=cut, amount="93.05", currency="USD", commerce_name="UBER EATS")      # not on it
    _tx(client, card["id"], date=cut, amount="7.25", currency="USD", commerce_name="SEGURO FRAUDE")   # insurance: skipped
    _tx(client, card["id"], date="2026-09-20", amount="100", commerce_name="AFTER CUT")
    pos = client.get("/api/debt/positions").json()[0]
    assert float(pos["purchases_since_crc"]) == 777 + 100
    assert float(pos["purchases_since_usd"]) == pytest.approx(93.05)
    assert float(pos["balance_now_crc"]) == 3500 + 877


def test_snapshot_export_has_the_numbers_and_no_identifiers(client):
    card = client.post("/api/cards", json={"name": "Test Amex", "last_four": "7392", "color": "#112233"}).json()
    client.post("/api/statements/upload", files={"file": ("s.pdf", make_pdf(statement_text(acct="7391", card="7392")), "application/pdf")})
    client.post("/api/payments", json={"card_id": card["id"], "amount": "1000", "currency": "CRC", "date": "2026-09-25"})
    _tx(client, card["id"], date="2026-09-22", amount="4321", commerce_name="SECRET SHOP", transaction_type="purchase")

    md = client.get("/api/export/snapshot").text
    js = client.get("/api/export/snapshot?format=json").json()
    assert "Personal finance snapshot" in md and "Test Amex" in md
    assert js["debt_summary"]["highest_rate_currency"] == "CRC"
    [c] = js["cards"]
    assert c["latest_statement"]["interest_rate_crc_pct"] == 35.88
    assert c["position_now"]["status"] == "unpaid"   # the $6 dollar minimum is still open
    assert c["position_now"]["paid_since_statement_crc"] == 1000.0
    assert js["statement_history"][0]["interest_crc"] == 200.0
    # no card/account numbers, and no transactions unless asked
    for text in (md, json.dumps(js)):
        assert "7391" not in text and "7392" not in text
        assert "SECRET SHOP" not in text
    with_tx = client.get("/api/export/snapshot?format=json&include_transactions=true").json()
    assert any(t["merchant"] == "SECRET SHOP" for t in with_tx["transactions_last_90_days"])

    r = client.get("/api/export/snapshot")
    assert "attachment" in r.headers["content-disposition"] and r.headers["content-disposition"].endswith('.txt"')
    assert client.get("/api/export/snapshot?format=pdf").status_code == 400


def test_snapshot_export_works_with_nothing_imported(client):
    r = client.get("/api/export/snapshot")
    assert r.status_code == 200 and "No bank statements imported" in r.text


# ---- DAVIbank -----------------------------------------------------------------

from statement_fixtures import DAVI_TEXT


def test_davibank_parses_totals_and_movements():
    (st,) = sp.parse_text(DAVI_TEXT)
    assert st.bank == "DAVIbank" and st.account_last4 == "1111" and st.period == "2026-09"
    assert st.status == "ok", st.warnings
    assert st.amounts["CRC"]["cash_payment"] == Decimal("13500.00") == st.amounts["CRC"]["closing_balance"]
    assert st.amounts["USD"]["purchases_total"] == Decimal("40.00")
    assert st.amounts["CRC"]["payments_total"] == Decimal("500.00")
    buys = [m for m in st.movements if m.kind == "purchase"]
    assert [(m.merchant, m.currency, m.amount) for m in buys] == [
        ("UBER RIDES", "CRC", Decimal("1000.00")),
        ("TIENDA UNO", "CRC", Decimal("2500.00")),
        ("TIENDA UNO", "CRC", Decimal("-200.00")),
        ("STREAMING SUBSCR", "USD", Decimal("40.00")),
    ]
    assert [(m.kind, m.amount) for m in st.movements if m.kind == "payment"] == [("payment", Decimal("500.00"))]


def test_davibank_wrong_currency_guess_is_flagged():
    (st,) = sp.parse_text(DAVI_TEXT.replace("Total compras del período (17/08/2026 al 18/09/2026) 3,300.00 40.00",
                                            "Total compras del período (17/08/2026 al 18/09/2026) 3,300.00 0.00"))
    assert st.status == "needs_review"


def test_davibank_import_creates_card_and_transactions_once(client):
    from backend import models, statements
    from backend.database import SessionLocal
    db = SessionLocal()
    try:
        rows, added = statements.import_pdf_with_transactions(db, make_pdf(DAVI_TEXT))
        assert added == 5 and rows[0].card is not None and rows[0].card.last_four == "1112"
        _, again = statements.import_pdf_with_transactions(db, make_pdf(DAVI_TEXT))
        assert again == 0
        assert db.query(models.Transaction).count() == 5
        assert db.query(models.Card).count() == 1
    finally:
        db.close()


def test_davibank_dollar_payments_are_told_apart_by_the_totals():
    text = DAVI_TEXT.replace("Pagos recibidos -500.00 -0.00", "Pagos recibidos -500.00 -30.00").replace(
        "29/08/2026 SEL - Pago de la Cuenta de Débito (-500.00) (400.00) (100.00)",
        "29/08/2026 SEL - Pago de la Cuenta de Débito (-500.00) (400.00) (100.00)\\n"
        "30/08/2026 SEL - Pago de la Cuenta de Débito (-20.00) (20.00) 0.00\\n"
        "31/08/2026 SEL - Pago de la Cuenta de Débito (-10.00) (10.00) 0.00").replace("\\n", "\n")
    text = text.replace("Saldo anterior 10,000.00 0.00", "Saldo anterior 10,000.00 30.00")
    (st,) = sp.parse_text(text)
    pays = {(m.amount, m.currency) for m in st.movements if m.kind == "payment"}
    assert pays == {(Decimal("500.00"), "CRC"), (Decimal("20.00"), "USD"), (Decimal("10.00"), "USD")}
    assert not any("payment lines" in w for w in st.warnings)


def test_auto_updating_payoff_plan_follows_payments(client):
    card = _upload_with_card(client)
    plan = {"balance_as_of": "2026-01-01", "balance_crc": "9999", "balance_usd": "0",
            "annual_rate_crc": "0", "annual_rate_usd": "0",
            "monthly_payment_crc": "700", "monthly_payment_usd": "10"}

    # without auto-update the plan keeps what was typed in
    client.put(f"/api/cards/{card['id']}/payoff-plan", json=plan)
    client.post("/api/payments", json={"card_id": card["id"], "amount": "1000", "currency": "CRC", "date": "2026-09-25"})
    kept = client.get(f"/api/cards/{card['id']}/payoff-plan").json()["plan"]
    assert float(kept["balance_crc"]) == 9999 and kept["auto_update"] is False

    # with it, balance / rates / date follow the statement less payments since;
    # the payment the user chose stays
    saved = client.put(f"/api/cards/{card['id']}/payoff-plan", json={**plan, "auto_update": True}).json()["plan"]
    assert float(saved["balance_crc"]) == 2500 and float(saved["balance_usd"]) == 41
    assert saved["balance_as_of"] == "2026-09-25" and float(saved["annual_rate_crc"]) == 35.88
    assert float(saved["monthly_payment_crc"]) == 700

    made = client.post("/api/payments", json={"card_id": card["id"], "amount": "6", "currency": "USD", "date": "2026-09-28"}).json()
    now = client.get(f"/api/cards/{card['id']}/payoff-plan").json()["plan"]
    assert float(now["balance_usd"]) == 35 and now["balance_as_of"] == "2026-09-28"

    client.delete(f"/api/payments/{made['id']}")
    back = client.get(f"/api/cards/{card['id']}/payoff-plan").json()["plan"]
    assert float(back["balance_usd"]) == 41 and back["balance_as_of"] == "2026-09-25"


def test_payments_list_filters_by_card(client):
    card = _upload_with_card(client)
    other = client.post("/api/cards", json={"name": "Other", "last_four": "9999", "color": "#000000"}).json()
    client.post("/api/payments", json={"card_id": card["id"], "amount": "10", "currency": "CRC", "date": "2026-10-01"})
    client.post("/api/payments", json={"card_id": other["id"], "amount": "2", "currency": "USD", "date": "2026-10-02"})
    assert len(client.get("/api/payments?limit=500").json()) == 2
    assert [p["currency"] for p in client.get(f"/api/payments?card_id={other['id']}").json()] == ["USD"]


# ---- Banco de Costa Rica (BCR) ------------------------------------------------

from datetime import date

from statement_fixtures import BCR_TEXT


def test_bcr_parses_totals_and_movements():
    (st,) = sp.parse_text(BCR_TEXT)
    assert st.bank == "BCR" and st.card_last4s == ["9999"] and st.account_last4 == "1111"
    assert st.status == "ok", st.warnings
    assert st.period == "2026-11" and st.cut_date == date(2026, 11, 6)
    assert st.cash_due_date == date(2026, 11, 21) and st.min_due_date == date(2026, 12, 5)
    assert (st.limit_currency, st.credit_limit, st.available) == ("CRC", Decimal("50000.00"), Decimal("37700.00"))
    crc = st.amounts["CRC"]
    assert crc["min_payment"] == Decimal("1500.00") and crc["cash_payment"] == Decimal("12250.00")
    assert crc["closing_balance"] == Decimal("12300.00") and crc["apr"] == Decimal("32.50")
    assert [(m.kind, m.merchant, m.amount) for m in st.movements] == [
        ("payment", "PAGO CANAL DIGITAL", Decimal("1000.00")),
        ("purchase", "SUPERMERCADO UNO SAN JOSE", Decimal("2500.00")),
        ("purchase", "FARMACIA DOS CARTAGO", Decimal("500.00")),
    ]


def test_bcr_missing_purchase_line_is_flagged():
    (st,) = sp.parse_text(BCR_TEXT.replace("04/11/26 FARMACIA DOS CARTAGO CR  /  188 500.0000000002\n", ""))
    assert st.status == "needs_review"
    assert any("Purchase lines add up" in w for w in st.warnings)


def test_bcr_import_creates_card_and_transactions_once(client):
    from backend import models, statements
    from backend.database import SessionLocal
    db = SessionLocal()
    try:
        rows, added = statements.import_pdf_with_transactions(db, make_pdf(BCR_TEXT))
        assert added == 3 and rows[0].card.last_four == "9999"
        assert rows[0].card.credit_limit_crc == Decimal("50000.00")
        _, again = statements.import_pdf_with_transactions(db, make_pdf(BCR_TEXT))
        assert again == 0 and db.query(models.Transaction).count() == 3
    finally:
        db.close()


# ---------------------------------------------------------------------------
# BAC debit / savings account statements
# ---------------------------------------------------------------------------

def _debit_pdf(text=None):
    from statement_fixtures import DEBIT_TEXT
    return make_pdf(text or DEBIT_TEXT, font="Courier")


def test_debit_statement_columns_and_totals():
    main, second = sp.parse_debit_pdf(_debit_pdf())
    assert (main.account_last4, main.currency, main.brand, main.period) == ("2233", "CRC", "VISA", "2026-10")
    assert main.status == "ok" and second.status == "ok"
    assert [m.description for m in main.movements if m.is_credit] == ["PAGO EMPRESA SALARIO"]
    assert main.movements[0].date.isoformat() == "2026-09-29"          # SEP line on an OCT statement
    assert [m.is_credit for m in second.movements] == [True]


def test_debit_statement_that_does_not_add_up_is_flagged():
    from statement_fixtures import DEBIT_TEXT
    main, _ = sp.parse_debit_pdf(_debit_pdf(DEBIT_TEXT.replace("5   60,500.00", "5   60,600.00")))
    assert main.status == "needs_review" and "Debits read" in main.warnings[0]


def test_upload_debit_statement_imports_spending_once(client):
    # Already in the app from Gmail: the supermarket purchase, alerted a day earlier.
    client.post("/api/cards", json={"name": "VISA Debito", "last_four": "9999", "color": "#112233"})
    card_id = client.get("/api/cards").json()[0]["id"]
    r = client.post("/api/transactions", json={"date": "2026-09-28", "amount": "2500.00", "currency": "CRC",
                                               "commerce_name": "SUPER TEST", "card_id": card_id,
                                               "transaction_type": "purchase"})
    assert r.status_code in (200, 201), r.text

    r = client.post("/api/statements/upload", files={"file": ("d.pdf", _debit_pdf(), "application/pdf")})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["statements"] == [] and body["transactions_added"] == 2
    main = next(a for a in body["debit_accounts"] if a["account_last4"] == "2233")
    # card payment + transfer to the person's own other account are not spending
    assert (main["added"], main["already_had"], main["skipped_payments"], main["credits"]) == (2, 1, 2, 1)
    assert main["card_name"] == "BAC VISA - cuenta ••2233"

    from backend import models
    from backend.database import SessionLocal
    db = SessionLocal()
    try:
        imported = db.query(models.Transaction).filter(models.Transaction.gmail_message_id.like("statement:debit:%")).all()
        assert sorted(t.commerce_name for t in imported) == ["CAFE PRUEBA", "SINPE MOVIL Almuerzo"]
        assert {t.card.card_type for t in imported} == {"debit"}
    finally:
        db.close()

    again = client.post("/api/statements/upload", files={"file": ("d.pdf", _debit_pdf(), "application/pdf")}).json()
    assert again["transactions_added"] == 0
    assert client.get("/api/statements").json() == []      # never shows up as card debt


def test_debit_statement_goes_to_the_card_linked_to_the_account(client):
    # The card's own number (4321) is not the account's (IBAN ...2233): the link joins them.
    r = client.post("/api/cards", json={"name": "VISA Debito", "last_four": "4321", "card_type": "debit",
                                        "account_last4": "2233"})
    assert r.status_code in (200, 201), r.text
    assert client.post("/api/cards", json={"name": "Bad", "account_last4": "22x3"}).status_code == 422
    body = client.post("/api/statements/upload", files={"file": ("d.pdf", _debit_pdf(), "application/pdf")}).json()
    main = next(a for a in body["debit_accounts"] if a["account_last4"] == "2233")
    assert main["added"] == 3 and main["card_name"] == "VISA Debito"
    assert [c["last_four"] for c in client.get("/api/cards").json()] == ["4321"]     # no extra card per account


def test_debit_account_that_does_not_add_up_imports_nothing(client):
    from statement_fixtures import DEBIT_TEXT
    pdf = _debit_pdf(DEBIT_TEXT.replace("5   60,500.00", "5   60,600.00"))
    body = client.post("/api/statements/upload", files={"file": ("d.pdf", pdf, "application/pdf")}).json()
    main = next(a for a in body["debit_accounts"] if a["account_last4"] == "2233")
    assert main["status"] == "needs_review" and main["added"] == 0 and main["warnings"]


def test_debit_dollar_purchase_with_iva_line_matches_the_gmail_dollar_charge(client):
    from statement_fixtures import DEBIT_TEXT, _mv
    text = DEBIT_TEXT.replace("  5   60,500.00", "  6   60,500.00").replace(
        _mv("102400000", "OCT/24", "CAFE PRUEBA", "3,000.00"),
        _mv("102400000", "OCT/24", "IVA -Disney Plus-Burbank", "400.00") + "\n"
        + _mv("102400000", "OCT/24", "Disney Plus B", "2,600.00"))
    # Gmail saw it in dollars the day before: 3,000 colones (with IVA) / 5.50 = 545 per dollar.
    r = client.post("/api/transactions", json={"date": "2026-10-23", "amount": "5.50", "currency": "USD",
                                               "commerce_name": "Disney Plus", "transaction_type": "purchase"})
    assert r.status_code in (200, 201), r.text
    body = client.post("/api/statements/upload", files={"file": ("d.pdf", _debit_pdf(text), "application/pdf")}).json()
    main = next(a for a in body["debit_accounts"] if a["account_last4"] == "2233")
    assert main["status"] == "ok", main["warnings"]
    # SUPER TEST + SINPE are new; Disney (2 lines, one purchase) is the Gmail dollar charge.
    assert (main["added"], main["already_had"]) == (2, 1)


def test_snapshot_brief_follows_the_chosen_focus_order_and_language(client):
    md = client.get("/api/export/snapshot?focus=invest,debt,nonsense&lang=es").text
    assert "Answer in Spanish" in md
    assert md.index("Step 1 - General check-up") < md.index("Focus: Start saving and investing") \
        < md.index("Focus: Get out of credit card")
    assert "nonsense" not in md
    js = client.get("/api/export/snapshot?format=json").json()
    brief = js["instructions_for_the_assistant"]
    assert brief["focus_areas"] == [] and "didn't pick a focus" in brief["priority"]
    assert [h["key"] for h in js["key_figures"]["health_check"]] == [
        "savings_rate", "minimums_vs_income", "debt_cost_vs_income", "debt_in_months_of_income",
        "credit_used", "interest_charged", "emergency_fund"]


def test_snapshot_about_me_feeds_the_emergency_fund(client):
    assert client.put("/api/budget-settings", json={"expected_monthly_income": "1000000"}).status_code == 200
    js = client.get("/api/export/snapshot?format=json&savings_crc=250000&other_debts=Car%20loan&notes=" + "x" * 5000).json()
    assert js["about_me"]["savings_available_crc"] == 250000.0
    assert js["about_me"]["other_debts"] == "Car loan"
    assert len(js["about_me"]["notes"]) == 2000
    assert not any(m.startswith("Other debts") for m in js["missing_information"])
    assert js["key_figures"]["average_monthly_income_crc"] == 1000000.0   # nothing logged: the expected income
    bad = client.get("/api/export/snapshot?format=json&savings_crc=abc").json()
    assert bad["about_me"]["savings_available_crc"] is None
    fund = bad["key_figures"]["health_check"][-1]
    assert fund["key"] == "emergency_fund" and fund["status"] == "unknown"


def test_snapshot_keeps_recurring_merchants_private_unless_asked(client):
    card = client.post("/api/cards", json={"name": "Visa", "last_four": "1111", "color": "#112233"}).json()
    from datetime import date, timedelta
    today = date.today()
    for back in (5, 35, 65):
        _tx(client, card["id"], date=(today - timedelta(days=back)).isoformat(), amount="5990",
            commerce_name="GYM SECRETO", transaction_type="purchase")
    plain = client.get("/api/export/snapshot?format=json").json()
    assert "GYM SECRETO" not in json.dumps(plain)
    assert plain["spending_habits_last_90_days"]["recurring_charges_count"] == 1
    shared = client.get("/api/export/snapshot?format=json&include_transactions=true").json()
    assert shared["spending_habits_last_90_days"]["recurring_charges"][0]["merchant"] == "GYM SECRETO"


def test_advice_page_is_served(client):
    assert client.get("/advice").status_code == 200
