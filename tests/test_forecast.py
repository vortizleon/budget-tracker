"""Month-end forecast: projection, range, safe-to-spend, upcoming, outlook, accuracy."""
from datetime import date
from decimal import Decimal

import pytest

from backend import forecast, models
from backend.database import SessionLocal

TODAY = date(2026, 12, 10)


@pytest.fixture
def db(client):
    session = SessionLocal()
    yield session
    session.close()


def category(db, name, kind="expense"):
    c = models.Category(name=name, category_type=kind)
    db.add(c)
    db.flush()
    return c


def buy(db, day, amount, cat, name="SHOP", currency="CRC", **kw):
    db.add(models.Transaction(
        date=day, amount=Decimal(amount), currency=currency, commerce_name=name,
        transaction_type="purchase", category_id=cat.id if cat else None, **kw,
    ))


def seed_history(db, months=((2026, 9), (2026, 10), (2026, 11))):
    """Three steady months: 12 supermarket runs of 10k, rent 300k on the 2nd, Netflix 5k on the 15th."""
    food, rent, subs = category(db, "Supermarket"), category(db, "Rent"), category(db, "Subscriptions")
    for y, m in months:
        for i in range(12):
            buy(db, date(y, m, 1 + i * 2), 10000, food)
        buy(db, date(y, m, 2), 300000, rent, name="ALQUILER")
        buy(db, date(y, m, 15), 5000, subs, name="NETFLIX")
    db.commit()
    return food, rent, subs


def test_empty_database(db):
    f = forecast.get_month_forecast(db, today=TODAY)
    assert f.history_months == 0
    assert f.lines == []
    assert len(f.daily) == 31
    assert f.projected_spend == 0
    assert f.outlook and len(f.outlook) == forecast.OUTLOOK_MONTHS


def test_projection_kinds_and_consistency(db):
    food, rent, _ = seed_history(db)
    for day in (1, 3, 5, 7, 9):   # on the usual pace: 5 runs by the 10th
        buy(db, date(2026, 12, day), 10000, food)
    db.add(models.BudgetSettings(expected_monthly_income=Decimal(1000000), usd_to_crc_rate=Decimal(500)))
    db.commit()

    f = forecast.get_month_forecast(db, today=TODAY)
    assert f.history_months == 3
    lines = {l.category_name: l for l in f.lines}
    # Rent isn't paid yet this month: lumpy -> usual month, a "planned" bill.
    assert lines["Rent"].kind == "planned" and lines["Rent"].basis == "history"
    assert lines["Rent"].projected == Decimal("300000.00")
    # Groceries: frequent -> blended, steerable.
    assert lines["Supermarket"].kind == "everyday" and lines["Supermarket"].basis == "blend"
    # 5 runs so far; usual month says 70k more, pace says 105k more, blended by 10/31.
    assert Decimal(125000) <= lines["Supermarket"].projected <= Decimal(135000)

    # The pieces add up.
    assert f.projected_left == f.income_base - f.total_debt - f.projected_spend
    assert abs(f.safe_to_spend - f.everyday_rest - f.projected_left) <= Decimal("0.02")
    assert f.projected_low <= f.projected_spend <= f.projected_high
    assert f.daily[-1].projected == f.projected_spend
    assert f.daily[TODAY.day - 1].actual == f.spent_so_far
    assert f.daily[TODAY.day].actual is None
    assert f.safe_per_day == (f.safe_to_spend / 21).quantize(Decimal("0.01"))
    assert f.typical_total == Decimal("425000.00")


def test_one_off_purchase_is_not_extrapolated(db):
    food, _, _ = seed_history(db)
    buy(db, date(2026, 12, 2), 10000, food)
    buy(db, date(2026, 12, 3), 400000, food, name="BIG TV")  # 40x the usual run
    db.commit()
    line = next(l for l in forecast.get_month_forecast(db, today=TODAY).lines if l.category_name == "Supermarket")
    assert line.one_off == Decimal("400000.00")
    # Without the guard the pace would project ~1.3M for the month.
    assert line.projected < Decimal(560000)


def test_sparse_first_history_month_is_dropped(db):
    food, _, _ = seed_history(db)
    buy(db, date(2026, 8, 30), 10000, food)   # a partial sync of August: one purchase
    db.commit()
    f = forecast.get_month_forecast(db, today=TODAY)
    assert f.history_start == "2026-09"
    assert f.history_months == 3


def test_upcoming_outlook_and_cuotas(db):
    food, _, _ = seed_history(db)
    card = models.Card(name="Visa", last_four="1234", card_type="credit")
    db.add(card)
    db.flush()
    plan = models.InstallmentPlan(description="Laptop", total_amount=Decimal(60000), currency="CRC",
                                  num_installments=3, charge_day=18, card_id=card.id)
    db.add(plan)
    db.flush()
    for n, d in enumerate((date(2026, 11, 18), date(2026, 12, 18), date(2027, 1, 18)), start=1):
        buy(db, d, 20000, food, name="LAPTOP", card_id=card.id, installment_plan_id=plan.id, installment_number=n)
    db.commit()

    f = forecast.get_month_forecast(db, today=TODAY)
    assert f.scheduled_total == Decimal("20000.00")
    kinds = {(u.kind, u.name) for u in f.upcoming}
    assert ("cuota", "Laptop") in kinds
    assert ("recurring", "NETFLIX") in kinds   # 5k on the 15th, every month
    # Rent (usually the 2nd) hasn't shown up this month: flagged late rather than dropped.
    late = [u for u in f.upcoming if u.late]
    assert [(u.name, u.date) for u in late] == [("ALQUILER", date(2026, 12, 2))]
    assert all(u.date >= TODAY for u in f.upcoming if not u.late)
    assert [u.date for u in f.upcoming] == sorted(u.date for u in f.upcoming)

    jan = f.outlook[0]
    assert jan.month == "2027-01"
    assert jan.cuotas == Decimal("20000.00")
    assert jan.cuotas_ending == ["Laptop"]
    assert f.outlook[1].cuotas == 0


def test_accuracy_compares_last_month(db):
    food, _, _ = seed_history(db, months=((2026, 8), (2026, 9), (2026, 10), (2026, 11)))
    f = forecast.get_month_forecast(db, today=TODAY)
    assert f.accuracy is not None
    assert f.accuracy.month == "2026-11"
    assert f.accuracy.actual == Decimal("425000.00")
    assert abs(f.accuracy.error_pct) < 5   # steady history -> the forecast nailed it


def test_usd_is_converted(db):
    food = category(db, "Supermarket")
    buy(db, date(2026, 12, 1), 10, food, currency="USD")
    db.add(models.BudgetSettings(usd_to_crc_rate=Decimal(500)))
    db.commit()
    assert forecast.get_month_forecast(db, today=TODAY).spent_so_far == Decimal("5000.00")


def test_endpoint(client):
    r = client.get("/api/analytics/month-forecast")
    assert r.status_code == 200
    body = r.json()
    for key in ("daily", "upcoming", "outlook", "safe_to_spend", "projected_low", "projected_high", "lines"):
        assert key in body
