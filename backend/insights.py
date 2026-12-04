"""Spending habits for the Analytics view.

Everything is in CRC-equivalent (USD converted at the budget settings' rate) so
one number can answer "how much did I spend" - the per-currency charts stay
available elsewhere. Only real spending counts: purchases, not excluded, not
future-dated (upcoming Tasa Cero cuotas haven't happened yet).
"""
from collections import defaultdict
from datetime import date, timedelta
from decimal import Decimal
from statistics import mean, median, pstdev
from typing import Optional

from sqlalchemy.orm import Session, joinedload

from . import budgets, models, schemas

# Defaults - the Analytics view lets each be adjusted per request.
SMALL_PURCHASE_CRC = Decimal(5000)   # "cafecito" threshold
FREQUENT_MIN_VISITS = 3
RECURRING_LOOKBACK_DAYS = 185
RECURRING_MIN_MONTHS = 3
RECURRING_MAX_VARIATION = 0.25       # std-dev / mean of the amounts
TREND_MONTHS = 12


def _month_key(d: date) -> str:
    return f"{d.year:04d}-{d.month:02d}"


def _add_months(year: int, month: int, delta: int) -> tuple[int, int]:
    index = year * 12 + (month - 1) + delta
    return index // 12, index % 12 + 1


def _weekday_counts(start: date, end: date) -> list[int]:
    """How many Mondays, Tuesdays... the range holds (for per-weekday averages)."""
    counts = [0] * 7
    days = (end - start).days + 1
    for weekday in range(7):
        first = (weekday - start.weekday()) % 7
        counts[weekday] = 0 if first >= days else (days - 1 - first) // 7 + 1
    return counts


def get_insights(
    db: Session, start_date: Optional[date], end_date: Optional[date],
    small_threshold: Decimal = SMALL_PURCHASE_CRC,
    frequent_min_visits: int = FREQUENT_MIN_VISITS,
    recurring_min_months: int = RECURRING_MIN_MONTHS,
    recurring_max_variation: float = RECURRING_MAX_VARIATION,
) -> schemas.Insights:
    today = date.today()
    end = min(end_date or today, today)
    rate = Decimal(budgets.get_settings(db).usd_to_crc_rate)

    purchases = db.query(models.Transaction).options(joinedload(models.Transaction.category)).filter(
        models.Transaction.transaction_type == "purchase",
        models.Transaction.excluded == False,  # noqa: E712
        models.Transaction.date <= today,
    ).all()

    if start_date is None:
        start_date = min((t.date for t in purchases), default=end)
    start = min(start_date, end)
    days = (end - start).days + 1
    prev_end = start - timedelta(days=1)
    prev_start = prev_end - timedelta(days=days - 1)

    def crc(t) -> Decimal:
        return Decimal(t.amount) * rate if t.currency == "USD" else Decimal(t.amount)

    current = [t for t in purchases if start <= t.date <= end]
    previous = [t for t in purchases if prev_start <= t.date <= prev_end]

    total = sum((crc(t) for t in current), Decimal(0))
    prev_total = sum((crc(t) for t in previous), Decimal(0))
    count = len(current)

    # --- Day of week: average spent on each Monday, Tuesday...
    weekday_sum = [Decimal(0)] * 7
    weekday_txns = [0] * 7
    for t in current:
        weekday_sum[t.date.weekday()] += crc(t)
        weekday_txns[t.date.weekday()] += 1
    occurrences = _weekday_counts(start, end)
    weekdays = [
        schemas.InsightWeekday(
            weekday=i, total=weekday_sum[i], count=weekday_txns[i],
            average=(weekday_sum[i] / occurrences[i]) if occurrences[i] else Decimal(0),
        )
        for i in range(7)
    ]
    weekend_total = weekday_sum[5] + weekday_sum[6]

    # --- Categories, with the same-length previous period for comparison
    cats: dict = {}

    def cat_entry(t):
        key = t.category_id or 0
        if key not in cats:
            c = t.category
            cats[key] = {
                "category_id": t.category_id,
                "name": c.name if c else "Uncategorized",
                "color": c.color if c else None,
                "icon": c.icon if c else None,
                "amount": Decimal(0), "previous_amount": Decimal(0), "count": 0,
            }
        return cats[key]

    for t in current:
        e = cat_entry(t)
        e["amount"] += crc(t)
        e["count"] += 1
    for t in previous:
        cat_entry(t)["previous_amount"] += crc(t)
    categories = sorted(
        (schemas.InsightCategory(**e) for e in cats.values()),
        key=lambda c: c.amount, reverse=True,
    )

    # --- Frequent places: where the money goes a little at a time
    by_merchant: dict = defaultdict(list)
    for t in current:
        if t.commerce_name:
            by_merchant[t.commerce_name.strip().upper()].append(t)
    frequent = []
    for txns in by_merchant.values():
        if len(txns) < frequent_min_visits:
            continue
        spent = sum((crc(t) for t in txns), Decimal(0))
        frequent.append(schemas.InsightMerchant(
            name=txns[0].commerce_name.strip(), visits=len(txns), total=spent,
            average=spent / len(txns), per_month=spent / days * 30,
        ))
    frequent.sort(key=lambda m: (m.visits, m.total), reverse=True)

    small = [t for t in current if crc(t) < small_threshold]
    small_total = sum((crc(t) for t in small), Decimal(0))

    largest = sorted(current, key=crc, reverse=True)[:3]

    # --- Recurring charges: same merchant, ~same amount, in 3+ different months
    lookback = today - timedelta(days=RECURRING_LOOKBACK_DAYS)
    recent_by_merchant: dict = defaultdict(list)
    for t in purchases:
        if t.date >= lookback and t.commerce_name and not t.installment_plan_id:
            recent_by_merchant[t.commerce_name.strip().upper()].append(t)
    recurring = []
    for txns in recent_by_merchant.values():
        months = {_month_key(t.date) for t in txns}
        if len(months) < recurring_min_months:
            continue
        amounts = [float(crc(t)) for t in txns]
        avg = mean(amounts)
        if avg <= 0 or pstdev(amounts) / avg > recurring_max_variation:   # amounts vary a lot -> a habit, not a subscription
            continue
        monthly = Decimal(str(median(amounts))) * Decimal(len(txns)) / Decimal(len(months))
        recurring.append(schemas.InsightRecurring(
            name=txns[0].commerce_name.strip(), months=len(months),
            monthly=monthly, yearly=monthly * 12,
            last_date=max(t.date for t in txns),
        ))
    recurring.sort(key=lambda r: r.monthly, reverse=True)

    # --- Income vs spending, month by month (the savings picture)
    income_rows = db.query(models.IncomeEntry).filter(models.IncomeEntry.pending == False).all()

    def income_crc(e) -> Decimal:
        return Decimal(e.amount) * rate if e.currency == "USD" else Decimal(e.amount)

    income = sum((income_crc(e) for e in income_rows if start <= e.date <= end), Decimal(0))
    expected = budgets.get_settings(db).expected_monthly_income
    expected = Decimal(expected) if expected else Decimal(0)

    spend_by_month: dict = defaultdict(Decimal)
    for t in purchases:
        spend_by_month[_month_key(t.date)] += crc(t)
    income_by_month: dict = defaultdict(Decimal)
    for e in income_rows:
        income_by_month[_month_key(e.date)] += income_crc(e)
    first_data = min([t.date for t in purchases] + [e.date for e in income_rows], default=end)
    months = []
    for back in range(TREND_MONTHS - 1, -1, -1):
        y, m = _add_months(end.year, end.month, -back)
        if (y, m) < (first_data.year, first_data.month):
            continue
        key = f"{y:04d}-{m:02d}"
        logged = income_by_month.get(key, Decimal(0))
        months.append(schemas.InsightMonth(
            month=key, spent=spend_by_month.get(key, Decimal(0)),
            # A month with no paycheck logged falls back to the expected income from Budgets.
            income=logged or expected, income_estimated=not logged and expected > 0,
        ))

    return schemas.Insights(
        start_date=start, end_date=end, days=days, usd_to_crc_rate=rate,
        total=total, previous_total=prev_total, previous_start=prev_start, previous_end=prev_end,
        count=count,
        average_ticket=total / count if count else Decimal(0),
        daily_average=total / days,
        weekend_share=(weekend_total / total) if total else Decimal(0),
        income=income, expected_monthly_income=expected,
        weekdays=weekdays, categories=categories, frequent=frequent[:8],
        small_count=len(small), small_total=small_total, small_threshold=small_threshold,
        largest=[schemas.InsightPurchase(name=t.commerce_name or "", date=t.date, amount=crc(t)) for t in largest],
        recurring=recurring, months=months,
    )
