"""Month-end forecast: where the current month is headed, what is already
committed, how much can still be spent day to day, and the months after.

Per category, the rest of the month is estimated two ways and blended by how
far into the month we are:
  - pace:    this month's spending per day, times the days left
  - history: the category's typical month (mean of past full months) minus
             what's already been spent
Early in the month history dominates (a few days of pace is noise); by the
end, pace does. Categories with fewer than 3 purchases a month (rent, bills,
big occasional buys) are lumpy, so they use history alone - one rent payment
on the 1st shouldn't project to 30 rent payments. These are the "planned"
categories; the rest are "everyday" spending, the part that can be steered.

Robustness:
  - a one-off purchase (several times the category's usual purchase) counts
    as spent but isn't extrapolated by the pace,
  - a history month only counts if syncing covered it from its first day and
    it isn't a sparse partial sync (few purchases compared to the others),
  - Tasa Cero cuotas are known exactly, so they're added on their dates,
  - the likely range comes from how much the rest of the month actually
    varied in past months (it narrows as the month goes on),
  - last month's forecast (made on the same day) is checked against what
    really happened, so the page can say how far off it tends to be.

All amounts are CRC, USD converted at the budget settings rate."""
from calendar import monthrange
from datetime import date, timedelta
from decimal import Decimal
from math import ceil
from statistics import mean, median, pstdev
from typing import Dict, List, Optional

from sqlalchemy import func
from sqlalchemy.orm import Session, joinedload

from . import budgets, debt, models, payoff, schemas

HISTORY_MONTHS = 6
LUMPY_TXNS_PER_MONTH = 3
SPARSE_MONTH_RATIO = 0.4    # fewer purchases than this share of the busiest month = partial sync
ONE_OFF_MULTIPLE = 4        # a purchase this many times the category's median purchase...
ONE_OFF_MIN_HISTORY = 5     # ...judged once the category has this many past purchases
FALLBACK_SPREAD = Decimal("0.25")  # range +-25% of the rest when there's no history to measure it
OUTLOOK_MONTHS = 6
UPCOMING_DAYS = 30
RECURRING_LOOKBACK_DAYS = 185
RECURRING_MIN_MONTHS = 3
RECURRING_MAX_VARIATION = 0.25
ZERO = Decimal(0)
_q = budgets._q


def _add_months(d: date, n: int) -> date:
    index = d.year * 12 + (d.month - 1) + n
    return date(index // 12, index % 12 + 1, 1)


def _month_len(d: date) -> int:
    return monthrange(d.year, d.month)[1]


def _map_day(day: int, days: int, other_len: int) -> int:
    """Day `day` of a `days`-long month, as the same point of a month of `other_len` days."""
    return min(other_len, max(1, ceil(day * other_len / days)))


def _purchases(db: Session, start: date, end: date) -> List[models.Transaction]:
    return db.query(models.Transaction).options(
        joinedload(models.Transaction.category), joinedload(models.Transaction.installment_plan),
    ).filter(
        models.Transaction.transaction_type == "purchase",
        models.Transaction.excluded == False,  # noqa: E712
        models.Transaction.date >= start,
        models.Transaction.date <= end,
    ).all()


def _is_income(t: models.Transaction) -> bool:
    return bool(t.category and t.category.category_type == "income")


def _history_months(db: Session, start: date) -> List[date]:
    """Past full months to learn the typical month from, oldest first."""
    oldest = db.query(models.Transaction.date).filter(
        models.Transaction.transaction_type == "purchase",
    ).order_by(models.Transaction.date).first()
    if not oldest:
        return []
    months = [m for m in (_add_months(start, -k) for k in range(HISTORY_MONTHS, 0, -1)) if m >= oldest[0]]
    if not months:
        return []
    counts = {m: 0 for m in months}
    for (d,) in db.query(models.Transaction.date).filter(
        models.Transaction.transaction_type == "purchase",
        models.Transaction.installment_plan_id.is_(None),
        models.Transaction.date >= months[0], models.Transaction.date < start,
    ):
        counts[d.replace(day=1)] += 1
    busiest = max(counts.values())
    while months and counts[months[0]] < busiest * SPARSE_MONTH_RATIO:
        months.pop(0)  # a half-synced first month would drag the averages down
    return months


def _project(db: Session, as_of: date, rate: Decimal) -> dict:
    """The per-category projection for as_of's month, without budgets."""
    start = as_of.replace(day=1)
    days_in_month = _month_len(start)
    end = start.replace(day=days_in_month)
    days_elapsed = as_of.day
    days_left = days_in_month - days_elapsed
    history = _history_months(db, start)
    n_hist = len(history)

    def crc(t) -> Decimal:
        return Decimal(t.amount) * rate if t.currency == "USD" else Decimal(t.amount)

    cats: Dict[Optional[int], dict] = {}

    def bucket(t) -> dict:
        key = t.category_id
        if key not in cats:
            cats[key] = {
                "name": t.category.name if t.category else "Uncategorized",
                "icon": t.category.icon if t.category else "📁",
                "color": t.category.color if t.category else None,
                "mtd_regular": ZERO, "mtd_cuotas": ZERO, "scheduled": ZERO,
                "mtd_amounts": [], "hist_amounts": [], "hist_total": ZERO,
            }
        return cats[key]

    # Per history month, per day: regular spending and everything (cuotas too).
    month_regular = {m: [ZERO] * (_month_len(m) + 1) for m in history}
    month_all = {m: [ZERO] * (_month_len(m) + 1) for m in history}
    actual_daily = [ZERO] * (days_in_month + 1)
    scheduled_daily = [ZERO] * (days_in_month + 1)

    for t in _purchases(db, history[0] if history else start, end):
        if _is_income(t):
            continue
        b = bucket(t)
        is_cuota = t.installment_plan_id is not None
        value = crc(t)
        if t.date < start:
            m = t.date.replace(day=1)
            month_all[m][t.date.day] += value
            if not is_cuota:  # cuotas are scheduled exactly, keep them out of "typical"
                month_regular[m][t.date.day] += value
                b["hist_total"] += value
                b["hist_amounts"].append(value)
        elif t.date <= as_of:
            actual_daily[t.date.day] += value
            if is_cuota:
                b["mtd_cuotas"] += value
            else:
                b["mtd_regular"] += value
                b["mtd_amounts"].append(value)
        elif is_cuota:
            b["scheduled"] += value
            scheduled_daily[t.date.day] += value
        # future-dated non-cuota rows (rare) are ignored - pace covers them

    weight = Decimal(days_elapsed) / Decimal(days_in_month)
    for b in cats.values():
        mtd = b["mtd_regular"]
        one_off = ZERO
        if len(b["hist_amounts"]) >= ONE_OFF_MIN_HISTORY:
            limit = median(b["hist_amounts"]) * ONE_OFF_MULTIPLE
            one_off = sum((a for a in b["mtd_amounts"] if a > limit), ZERO)
        steady = mtd - one_off
        pace_rest = steady / days_elapsed * days_left
        typical, hist_rest = None, ZERO
        if n_hist == 0:
            basis, rest, w = "pace", pace_rest, Decimal(1)
        else:
            typical = b["hist_total"] / n_hist
            hist_rest = max(typical - mtd, ZERO)
            if len(b["hist_amounts"]) / n_hist < LUMPY_TXNS_PER_MONTH:
                basis, rest, w = "history", hist_rest, Decimal(0)
            else:
                basis, rest, w = "blend", weight * pace_rest + (1 - weight) * hist_rest, weight
        spent = mtd + b["mtd_cuotas"]
        b.update(
            one_off=one_off, typical=typical, hist_rest=hist_rest, pace_rest=pace_rest,
            pace_month=steady / days_elapsed * days_in_month + one_off,
            basis=basis, rest=rest, weight=w, spent=spent,
            projected=spent + rest + b["scheduled"],
            kind="planned" if basis == "history" else "everyday",
        )

    spent_total = sum((b["spent"] for b in cats.values()), ZERO)
    rest_total = sum((b["rest"] for b in cats.values()), ZERO)
    scheduled_total = sum((b["scheduled"] for b in cats.values()), ZERO)
    projected_total = spent_total + rest_total + scheduled_total

    # How the rest of a month is usually spread over its remaining days, and
    # how much that rest varied from month to month (-> the likely range).
    shares, rests = [], []
    for m in history:
        n = _month_len(m)
        d0 = _map_day(days_elapsed, days_in_month, n)
        daily = month_regular[m]
        after = sum(daily[d0 + 1:], ZERO)
        rests.append(after)
        if after > 0:
            share = [ZERO] * (days_in_month + 1)
            for d in range(days_elapsed + 1, days_in_month + 1):
                share[d] = sum(daily[d0 + 1:_map_day(d, days_in_month, n) + 1], ZERO) / after
            shares.append(share)
    share = [ZERO] * (days_in_month + 1)
    for d in range(days_elapsed + 1, days_in_month + 1):
        share[d] = (sum((s[d] for s in shares), ZERO) / len(shares)) if shares \
            else Decimal(d - days_elapsed) / Decimal(days_left)
    if len(rests) >= 2:
        spread = Decimal(str(pstdev([float(r) for r in rests])))
    else:
        spread = rest_total * FALLBACK_SPREAD
    spread = min(spread, rest_total + scheduled_total)  # can't spend less than nothing more

    typical_cum = None
    if history:
        typical_cum = []
        for d in range(1, days_in_month + 1):
            typical_cum.append(sum((
                sum(month_all[m][1:_map_day(d, days_in_month, _month_len(m)) + 1], ZERO)
                for m in history), ZERO) / n_hist)

    return dict(
        start=start, end=end, as_of=as_of, days_in_month=days_in_month,
        days_elapsed=days_elapsed, days_left=days_left, history=history, weight=weight,
        cats=cats, spent_total=spent_total, rest_total=rest_total,
        scheduled_total=scheduled_total, projected_total=projected_total, spread=spread,
        share=share, actual_daily=actual_daily, scheduled_daily=scheduled_daily,
        typical_cum=typical_cum, month_all=month_all,
    )


def _daily(p: dict, last_month: Optional[List[Decimal]]) -> List[schemas.ForecastDay]:
    days = []
    spent = sum(p["actual_daily"][1:p["days_elapsed"] + 1], ZERO)
    actual = ZERO
    scheduled = ZERO
    for d in range(1, p["days_in_month"] + 1):
        if d <= p["days_elapsed"]:
            actual += p["actual_daily"][d]
            value = low = high = actual
        else:
            scheduled += p["scheduled_daily"][d]
            base = spent + scheduled
            value = base + p["rest_total"] * p["share"][d]
            low = max(base, value - p["spread"] * p["share"][d])
            high = value + p["spread"] * p["share"][d]
        days.append(schemas.ForecastDay(
            day=d,
            actual=_q(actual) if d <= p["days_elapsed"] else None,
            projected=_q(value), low=_q(low), high=_q(high),
            typical=_q(p["typical_cum"][d - 1]) if p["typical_cum"] else None,
            last_month=_q(last_month[d - 1]) if last_month else None,
        ))
    return days


def _last_month_cum(db: Session, start: date, days_in_month: int, rate: Decimal) -> Optional[List[Decimal]]:
    prev = _add_months(start, -1)
    n = _month_len(prev)
    daily = [ZERO] * (n + 1)
    rows = _purchases(db, prev, prev.replace(day=n))
    rows = [t for t in rows if not _is_income(t)]
    if not rows:
        return None
    for t in rows:
        daily[t.date.day] += Decimal(t.amount) * rate if t.currency == "USD" else Decimal(t.amount)
    return [sum(daily[1:_map_day(d, days_in_month, n) + 1], ZERO) for d in range(1, days_in_month + 1)]


def _upcoming(db: Session, today: date, rate: Decimal) -> List[schemas.ForecastUpcoming]:
    """Known money going out in the next UPCOMING_DAYS days."""
    horizon = today + timedelta(days=UPCOMING_DAYS)
    crc = lambda amount, cur: Decimal(amount) * rate if cur == "USD" else Decimal(amount)
    items: List[schemas.ForecastUpcoming] = []

    for t in _purchases(db, today + timedelta(days=1), horizon):
        if t.installment_plan_id is None:
            continue
        plan = t.installment_plan
        detail = f"{t.installment_number}/{plan.num_installments}" if plan and t.installment_number else None
        items.append(schemas.ForecastUpcoming(
            date=t.date, kind="cuota", name=(plan.description if plan else None) or t.commerce_name or "Tasa Cero",
            amount=_q(crc(t.amount, t.currency)), detail=detail,
        ))

    seen_names = set()
    for s in db.query(models.Subscription).filter(models.Subscription.is_active == True).all():  # noqa: E712
        when = budgets._day_in_month(today.year, today.month, s.billing_day)
        if when <= today:
            nxt = _add_months(today.replace(day=1), 1)
            when = budgets._day_in_month(nxt.year, nxt.month, s.billing_day)
        seen_names.add(s.name.strip().upper())
        if when <= horizon:
            items.append(schemas.ForecastUpcoming(
                date=when, kind="subscription", name=s.name, amount=_q(crc(s.amount, s.currency)),
            ))

    # Charges that repeat every month at about the same amount (detected).
    by_merchant: Dict[str, list] = {}
    for t in _purchases(db, today - timedelta(days=RECURRING_LOOKBACK_DAYS), today):
        if t.commerce_name and t.installment_plan_id is None and not _is_income(t):
            by_merchant.setdefault(t.commerce_name.strip().upper(), []).append(t)
    for key, txns in by_merchant.items():
        months = {t.date.replace(day=1) for t in txns}
        if len(months) < RECURRING_MIN_MONTHS or any(key in n or n in key for n in seen_names):
            continue
        amounts = [float(crc(t.amount, t.currency)) for t in txns]
        avg = mean(amounts)
        if avg <= 0 or pstdev(amounts) / avg > RECURRING_MAX_VARIATION or len(txns) > len(months) * 1.5:
            continue  # amounts vary a lot or several a month -> a habit, not a bill
        day = int(median(t.date.day for t in txns))
        charged_this_month = today.replace(day=1) in months
        if charged_this_month:
            nxt = _add_months(today.replace(day=1), 1)
            when, late = budgets._day_in_month(nxt.year, nxt.month, day), False
        else:
            when = budgets._day_in_month(today.year, today.month, day)
            late = when <= today
        if when <= horizon:
            items.append(schemas.ForecastUpcoming(
                date=when, kind="recurring", name=txns[0].commerce_name.strip(),
                amount=_q(Decimal(str(median(amounts)))), late=late,
            ))

    # Card payments due (from the latest statements). Paying a card isn't new
    # spending, but it's money that has to be there on the day.
    for p in debt.get_positions(db, today):
        due = p.cash_due_date
        owed = p.remaining_cash_crc + p.remaining_cash_usd * rate
        if due and today <= due <= horizon and owed > 0 and p.status != "paid":
            items.append(schemas.ForecastUpcoming(
                date=due, kind="card_payment", name=p.card_name, amount=_q(owed),
                minimum=_q(p.remaining_min_crc + p.remaining_min_usd * rate),
            ))

    items.sort(key=lambda i: (i.date, -i.amount))
    return items


def _outlook(db: Session, p: dict, income: Decimal, rate: Decimal) -> List[schemas.ForecastOutlookMonth]:
    """The next months: usual spending + known cuotas + card debt payments vs income."""
    typical = sum((b["typical"] for b in p["cats"].values() if b["typical"] is not None), ZERO) \
        if p["history"] else p["projected_total"] - p["scheduled_total"]
    first = _add_months(p["start"], 1)
    last = _add_months(p["start"], OUTLOOK_MONTHS + 1)
    cuotas: Dict[date, Decimal] = {}
    plan_last: Dict[int, tuple] = {}
    for t in _purchases(db, p["start"], last - timedelta(days=1)):
        if t.installment_plan_id is None:
            continue
        m = t.date.replace(day=1)
        cuotas[m] = cuotas.get(m, ZERO) + (Decimal(t.amount) * rate if t.currency == "USD" else Decimal(t.amount))
    for plan_id, end_date in db.query(
        models.Transaction.installment_plan_id, func.max(models.Transaction.date)
    ).filter(models.Transaction.installment_plan_id.isnot(None)).group_by(models.Transaction.installment_plan_id):
        plan_last[plan_id] = end_date
    plans = {pl.id: pl for pl in db.query(models.InstallmentPlan).all()}

    months = []
    for k in range(OUTLOOK_MONTHS):
        m = _add_months(first, k)
        debt_total = sum((d.amount for d in payoff.get_debt_for_month(db, m, rate)), ZERO)
        c = cuotas.get(m, ZERO)
        ending = sorted(
            plans[pid].description for pid, end_date in plan_last.items()
            if pid in plans and end_date.replace(day=1) == m
        )
        months.append(schemas.ForecastOutlookMonth(
            month=m.strftime("%Y-%m"), income=_q(income), typical_spend=_q(typical),
            cuotas=_q(c), debt=_q(debt_total), left=_q(income - typical - c - debt_total),
            cuotas_ending=ending,
        ))
    return months


def _accuracy(db: Session, p: dict, rate: Decimal) -> Optional[schemas.ForecastAccuracy]:
    """What this forecast said on the same day last month vs what happened."""
    prev = _add_months(p["start"], -1)
    if prev not in p["history"]:
        return None
    n = _month_len(prev)
    then = _project(db, prev.replace(day=min(p["as_of"].day, n)), rate)
    if not then["history"] or then["days_left"] == 0:
        return None
    actual = sum(p["month_all"][prev][1:], ZERO)
    said = then["projected_total"]
    if actual <= 0:
        return None
    return schemas.ForecastAccuracy(
        month=prev.strftime("%Y-%m"), day=then["days_elapsed"], said=_q(said),
        low=_q(said - then["spread"]), high=_q(said + then["spread"]), actual=_q(actual),
        error_pct=_q((said - actual) / actual * 100),
    )


def get_month_forecast(db: Session, today: Optional[date] = None) -> schemas.MonthForecast:
    today = today or date.today()
    month = today.strftime("%Y-%m")
    overview = budgets.get_overview(db, month)
    rate = Decimal(overview.settings.usd_to_crc_rate)
    budget_by_category = {l.category_id: l for l in overview.lines}

    p = _project(db, today, rate)
    cats = p["cats"]
    # Budgeted categories with nothing spent and no history still get a line.
    for line in overview.lines:
        if line.category_id not in cats:
            cats[line.category_id] = dict(
                name=line.category_name, icon=line.category_icon, color=line.category_color,
                spent=ZERO, scheduled=ZERO, projected=ZERO, rest=ZERO, typical=None,
                pace_month=ZERO, hist_rest=ZERO, pace_rest=ZERO, one_off=ZERO,
                basis="pace" if not p["history"] else "history", weight=ZERO, kind="everyday",
            )

    days_left = p["days_left"]
    lines = []
    for category_id, b in cats.items():
        bl = budget_by_category.get(category_id)
        budget = bl.adjusted_amount if bl else None
        spent, projected = b["spent"], b["projected"]
        if budget is None:
            status = "no_budget"
        elif spent > budget:
            status = "over"
        elif projected > budget:
            status = "at_risk"
        else:
            status = "on_track"
        if projected <= 0 and budget is None:
            continue
        room = budget - spent - b["scheduled"] if budget is not None else None
        kind = "planned" if (bl and bl.is_protected) else b["kind"]
        lines.append(schemas.ForecastLine(
            category_id=category_id,
            category_name=b["name"],
            category_icon=b["icon"],
            category_color=b.get("color"),
            kind=kind,
            budget=_q(budget) if budget is not None else None,
            spent_so_far=_q(spent),
            scheduled=_q(b["scheduled"]),
            projected=_q(projected),
            status=status,
            basis=b["basis"],
            typical_month=_q(b["typical"]) if b["typical"] is not None else None,
            pace_month=_q(b["pace_month"]),
            rest_from_typical=_q(b["hist_rest"]),
            rest_from_pace=_q(b["pace_rest"]),
            rest=_q(b["rest"]),
            pace_weight=p["weight"].quantize(Decimal("0.001")) if b["basis"] == "blend" else b["weight"],
            one_off=_q(b["one_off"]),
            room_left=_q(room) if room is not None else None,
            room_per_day=_q(room / days_left) if room is not None and room > 0 and days_left > 0 else None,
        ))

    # Biggest problems first: over, then at risk (by projected overshoot), then the rest by size.
    order = {"over": 0, "at_risk": 1, "on_track": 2, "no_budget": 3}
    lines.sort(key=lambda l: (order[l.status], -(l.projected - (l.budget or 0)), -l.projected))

    spent_total = p["spent_total"]
    projected_total = p["projected_total"]
    everyday = [b for b in cats.values() if b["kind"] == "everyday"]
    everyday_rest = sum((b["rest"] for b in everyday), ZERO)
    planned_rest = p["rest_total"] - everyday_rest
    everyday_steady = sum((b.get("mtd_regular", ZERO) - b["one_off"] for b in everyday), ZERO)
    available = overview.income_base - overview.total_debt
    safe = available - spent_total - p["scheduled_total"] - planned_rest
    left = available - projected_total
    typical_total = p["typical_cum"][-1] if p["typical_cum"] else None
    last_cum = _last_month_cum(db, p["start"], p["days_in_month"], rate)
    income_expected = Decimal(overview.settings.expected_monthly_income or 0)

    return schemas.MonthForecast(
        month=month,
        today=today,
        days_elapsed=p["days_elapsed"],
        days_in_month=p["days_in_month"],
        history_months=len(p["history"]),
        history_start=p["history"][0].strftime("%Y-%m") if p["history"] else None,
        pace_weight=p["weight"].quantize(Decimal("0.001")),
        income_base=overview.income_base,
        income_received=overview.income_received,
        income_expected=_q(income_expected),
        total_debt=overview.total_debt,
        spent_so_far=_q(spent_total),
        projected_spend=_q(projected_total),
        projected_low=_q(projected_total - p["spread"]),
        projected_high=_q(projected_total + p["spread"]),
        projected_left=_q(left),
        left_low=_q(left - p["spread"]),
        left_high=_q(left + p["spread"]),
        scheduled_total=_q(p["scheduled_total"]),
        planned_rest=_q(planned_rest),
        everyday_rest=_q(everyday_rest),
        one_off_total=_q(sum((b["one_off"] for b in cats.values()), ZERO)),
        safe_to_spend=_q(safe),
        safe_per_day=_q(safe / days_left) if days_left > 0 else None,
        everyday_per_day_so_far=_q(everyday_steady / p["days_elapsed"]),
        everyday_per_day_expected=_q(everyday_rest / days_left) if days_left > 0 else None,
        typical_total=_q(typical_total) if typical_total is not None else None,
        last_month_total=_q(last_cum[-1]) if last_cum else None,
        lines=lines,
        daily=_daily(p, last_cum),
        upcoming=_upcoming(db, today, rate),
        outlook=_outlook(db, p, income_expected or overview.income_base, rate),
        accuracy=_accuracy(db, p, rate),
    )
