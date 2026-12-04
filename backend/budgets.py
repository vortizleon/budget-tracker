"""Monthly budgets: per-category limits as a % of income or a fixed amount,
manually logged income (paychecks), and spending tracked against both.

All budget math is in CRC; USD purchases/income are converted with the
user-set rate in BudgetSettings."""
from sqlalchemy.orm import Session
from sqlalchemy import and_, func, or_
from typing import Dict, List, Optional, Tuple
from datetime import date, timedelta
from decimal import Decimal, ROUND_HALF_UP
from calendar import monthrange

from . import models, schemas, payoff


# Suggested % of monthly income per category, applied the first time the
# Budgets view is opened. Keyed by lowercase category name and covering both
# this install's categories and init_db.py's defaults; categories not listed
# start without a budget. Adds up to ~85% per install, leaving ~15% unbudgeted
# as savings (roughly the 50/30/20 rule: needs / wants / savings).
SUGGESTED_PERCENTAGES = {
    # Needs
    "rent": 30, "rent/mortgage": 30,
    "supermarket": 12,
    "transportation": 8,
    "home/utilities": 6, "utilities": 4, "home services": 2,
    "health": 3,
    "seguros tarjetas": 2,
    # Wants
    "rests": 5, "restaurants": 5,
    "takeout": 4,
    "bares": 2,
    "entertainment": 4,
    "shopping": 4,
    "subscriptions": 2,
    "other": 3,
}

# Essentials protected from debt cuts by default (lowercase names).
PROTECTED_BY_DEFAULT = {"rent", "rent/mortgage", "home/utilities", "utilities"}

TWO_PLACES = Decimal("0.01")


def _q(value: Decimal) -> Decimal:
    return Decimal(value).quantize(TWO_PLACES, rounding=ROUND_HALF_UP)


def parse_month(month: Optional[str]) -> Tuple[date, date]:
    """'YYYY-MM' (default: current month) -> (first day, last day)."""
    if month:
        year, mon = (int(p) for p in month.split("-"))
    else:
        today = date.today()
        year, mon = today.year, today.month
    return date(year, mon, 1), date(year, mon, monthrange(year, mon)[1])


# ============================================================================
# Settings
# ============================================================================

def get_settings(db: Session) -> models.BudgetSettings:
    """Get the settings row, creating it (and the suggested budgets) on
    first use - that's what makes the suggestion a one-time thing, so
    deleting every budget later doesn't bring the suggestions back."""
    settings = db.query(models.BudgetSettings).first()
    if settings is None:
        settings = models.BudgetSettings(usd_to_crc_rate=Decimal(505))
        db.add(settings)
        if db.query(models.Budget).count() == 0:
            _add_suggested_budgets(db)
        db.commit()
        db.refresh(settings)
    return settings


def update_settings(db: Session, update: schemas.BudgetSettingsUpdate) -> models.BudgetSettings:
    settings = get_settings(db)
    for field, value in update.model_dump(exclude_unset=True).items():
        if field in ("usd_to_crc_rate", "cards_by_cycle") and value is None:
            continue  # required columns
        setattr(settings, field, value)
    db.commit()
    db.refresh(settings)
    return settings


# ============================================================================
# Budgets
# ============================================================================

def _add_suggested_budgets(db: Session) -> int:
    categories = db.query(models.Category).filter(
        models.Category.category_type == "expense"
    ).all()
    added = 0
    for category in categories:
        name = category.name.strip().lower()
        pct = SUGGESTED_PERCENTAGES.get(name)
        if pct:
            db.add(models.Budget(
                category_id=category.id,
                percentage=Decimal(pct),
                is_protected=name in PROTECTED_BY_DEFAULT,
            ))
            added += 1
    return added


def reset_to_suggested(db: Session) -> int:
    """Replace all budgets with the suggested ones."""
    get_settings(db)
    db.query(models.Budget).delete()
    added = _add_suggested_budgets(db)
    db.commit()
    return added


def upsert_budget(db: Session, data: schemas.BudgetUpsert) -> models.Budget:
    if (data.percentage is None) == (data.amount is None):
        raise ValueError("Send exactly one of percentage or amount")
    category = db.query(models.Category).filter(models.Category.id == data.category_id).first()
    if category is None:
        raise LookupError("Category not found")

    budget = db.query(models.Budget).filter(models.Budget.category_id == data.category_id).first()
    if budget is None:
        budget = models.Budget(
            category_id=data.category_id,
            is_protected=category.name.strip().lower() in PROTECTED_BY_DEFAULT,
        )
        db.add(budget)
    budget.percentage = data.percentage
    budget.amount = data.amount
    db.commit()
    db.refresh(budget)
    return budget


def set_protected(db: Session, budget_id: int, is_protected: bool) -> bool:
    budget = db.query(models.Budget).filter(models.Budget.id == budget_id).first()
    if budget is None:
        return False
    budget.is_protected = is_protected
    db.commit()
    return True


def delete_budget(db: Session, budget_id: int) -> bool:
    budget = db.query(models.Budget).filter(models.Budget.id == budget_id).first()
    if budget is None:
        return False
    db.delete(budget)
    db.commit()
    return True


# ============================================================================
# Income
# ============================================================================

def _to_crc(amount: Decimal, currency: str, rate: Decimal) -> Decimal:
    return Decimal(amount) * Decimal(rate) if currency == "USD" else Decimal(amount)


def _income_to_response(entry: models.IncomeEntry, rate: Decimal) -> schemas.IncomeEntryResponse:
    return schemas.IncomeEntryResponse(
        id=entry.id,
        date=entry.date,
        amount=entry.amount,
        currency=entry.currency,
        description=entry.description,
        pending=bool(entry.pending),
        is_extra=bool(entry.is_extra),
        amount_crc=_q(_to_crc(entry.amount, entry.currency, rate)),
    )


def create_income(db: Session, data: schemas.IncomeEntryCreate) -> schemas.IncomeEntryResponse:
    if data.currency not in ("CRC", "USD"):
        raise ValueError("Currency must be CRC or USD")
    entry = models.IncomeEntry(**data.model_dump())
    db.add(entry)
    db.commit()
    db.refresh(entry)
    return _income_to_response(entry, get_settings(db).usd_to_crc_rate)


def list_income(db: Session, start_date=None, end_date=None) -> list[schemas.IncomeEntryResponse]:
    query = db.query(models.IncomeEntry)
    if start_date:
        query = query.filter(models.IncomeEntry.date >= start_date)
    if end_date:
        query = query.filter(models.IncomeEntry.date <= end_date)
    rate = get_settings(db).usd_to_crc_rate
    return [_income_to_response(e, rate)
            for e in query.order_by(models.IncomeEntry.date.desc(), models.IncomeEntry.id.desc()).all()]


def receive_income(db: Session, income_id: int, on: Optional[date] = None):
    """Money that was owed arrived: it becomes income for the month it arrived in."""
    entry = db.get(models.IncomeEntry, income_id)
    if entry is None:
        return None
    entry.pending = False
    entry.is_extra = True          # money paid back: on top of the salary, not budgeted
    entry.date = on or date.today()
    db.commit()
    db.refresh(entry)
    return _income_to_response(entry, get_settings(db).usd_to_crc_rate)


def delete_income(db: Session, income_id: int) -> bool:
    entry = db.query(models.IncomeEntry).filter(models.IncomeEntry.id == income_id).first()
    if entry is None:
        return False
    db.delete(entry)
    db.commit()
    return True


# ============================================================================
# Monthly overview
# ============================================================================

def _day_in_month(year: int, month: int, day: int) -> date:
    """`day` of the month, clamped to its length (a cut on the 31st is the 30th in April)."""
    return date(year, month, min(day, monthrange(year, month)[1]))


def card_cycle(cutoff_day: int, month_start: date) -> Tuple[date, date]:
    """The billing cycle that cuts in the given month: (day after last month's
    cut, this month's cut). E.g. cut on the 18th, December -> Nov 19 .. Dec 18."""
    end = _day_in_month(month_start.year, month_start.month, cutoff_day)
    prev = month_start - timedelta(days=1)
    start = _day_in_month(prev.year, prev.month, cutoff_day) + timedelta(days=1)
    return start, end


def _due_after(cut: date, due_day: Optional[int]) -> Optional[date]:
    """First `due_day` after the cut (the payment date of that statement)."""
    if not due_day:
        return None
    candidate = _day_in_month(cut.year, cut.month, due_day)
    if candidate <= cut:
        nxt = cut.replace(day=1) + timedelta(days=32)
        candidate = _day_in_month(nxt.year, nxt.month, due_day)
    return candidate


def _due_day(db: Session, card: models.Card) -> Optional[int]:
    """The card's payment day: as set on the card, else from its latest statement."""
    if card.payment_due_day:
        return card.payment_due_day
    st = (db.query(models.Statement).filter(models.Statement.card_id == card.id,
                                            models.Statement.cash_due_date.isnot(None))
          .order_by(models.Statement.cut_date.desc()).first())
    return st.cash_due_date.day if st else None


def _cycle_cards(db: Session) -> List[models.Card]:
    return db.query(models.Card).filter(
        models.Card.card_type != "debit",
        models.Card.cutoff_day.isnot(None),
    ).all()


def _spending_by_category(
    db: Session, start: date, end: date, rate: Decimal,
    cycles: Optional[Dict[int, Tuple[date, date]]] = None,
) -> Tuple[Dict[Optional[int], Decimal], Dict[Optional[int], Decimal]]:
    """CRC-equivalent purchase totals, keyed by category id (None for no
    category), plus the same totals keyed by card id. Cards in `cycles` count
    their own billing-cycle window; everything else counts start..end."""
    cycles = cycles or {}
    return _purchases_in_windows(db, start, end, rate, cycles, excluded=False)


def _purchases_in_windows(db, start, end, rate, cycles, excluded: bool):
    """Purchase totals (CRC-equivalent) by category and by card, each card in its own
    window. excluded=True gives the charges for someone else instead of own spending."""
    cycles = cycles or {}
    T = models.Transaction
    by_month = and_(T.date >= start, T.date <= end)
    if cycles:
        by_month = and_(by_month, or_(T.card_id.is_(None), T.card_id.notin_(list(cycles))))
    window = or_(by_month, *(
        and_(T.card_id == card_id, T.date >= s, T.date <= e) for card_id, (s, e) in cycles.items()
    ))
    rows = db.query(T.category_id, T.card_id, T.currency, func.sum(T.amount)).filter(
        T.transaction_type == "purchase", T.excluded == excluded, window,
    ).group_by(T.category_id, T.card_id, T.currency).all()

    totals: Dict[Optional[int], Decimal] = {}
    per_card: Dict[Optional[int], Decimal] = {}
    for category_id, card_id, currency, total in rows:
        value = _to_crc(total or 0, currency, rate)
        totals[category_id] = totals.get(category_id, Decimal(0)) + value
        per_card[card_id] = per_card.get(card_id, Decimal(0)) + value
    return totals, per_card


def get_overview(db: Session, month: Optional[str] = None) -> schemas.BudgetOverview:
    start, end = parse_month(month)
    settings = get_settings(db)
    rate = Decimal(settings.usd_to_crc_rate)

    entries = db.query(models.IncomeEntry).filter(
        models.IncomeEntry.date >= start,
        models.IncomeEntry.date <= end,
        models.IncomeEntry.pending == False,
    ).order_by(models.IncomeEntry.date).all()
    income_entries = [_income_to_response(e, rate) for e in entries]
    received = sum((e.amount_crc for e in income_entries), Decimal(0))
    # Owed to the person: shown next to "left to spend", never counted until received.
    pending_income = [_income_to_response(e, rate) for e in db.query(models.IncomeEntry)
                      .filter(models.IncomeEntry.pending == True).order_by(models.IncomeEntry.date).all()]

    # Plan against the expected income until real income exceeds it (e.g. a
    # bonus) - otherwise every budget would be half-size between paychecks.
    expected = Decimal(settings.expected_monthly_income or 0)
    # The salary counts as expected until it has all arrived; entries marked extra
    # (aguinaldo, stocks, money paid back) come on top of it instead of replacing it.
    extra_received = sum((e.amount_crc for e in income_entries if e.is_extra), Decimal(0))
    regular_received = received - extra_received
    base = max(regular_received, expected) + extra_received
    # Budgets come from the regular income; anything above it is extra, which pays
    # card debt first instead of inflating every budget.
    budget_base = expected if expected > 0 else (regular_received if regular_received > 0 else base)
    extra = base - budget_base

    cycle_cards = _cycle_cards(db) if settings.cards_by_cycle else []
    cycles = {c.id: card_cycle(c.cutoff_day, start) for c in cycle_cards}
    spending, per_card = _spending_by_category(db, start, end, rate, cycles)
    _, others_per_card = _purchases_in_windows(db, start, end, rate, cycles, excluded=True)
    today = date.today()
    card_cycles = [
        schemas.BudgetCardCycle(
            card_id=c.id, card_name=c.name, start=cycles[c.id][0], end=cycles[c.id][1],
            due_date=_due_after(cycles[c.id][1], _due_day(db, c)),
            is_open=today <= cycles[c.id][1],
            spent=_q(per_card.get(c.id, Decimal(0))),
            others=_q(others_per_card.get(c.id, Decimal(0))),
        )
        for c in sorted(cycle_cards, key=lambda c: c.name)
    ]
    others_to_pay = sum(others_per_card.values(), Decimal(0))
    spent_by_cycle = sum((cc.spent for cc in card_cycles), Decimal(0))
    spent_by_month = sum((v for k, v in per_card.items() if k not in cycles), Decimal(0))

    # Planned amounts first (what the user set, before debt).
    budgets = db.query(models.Budget).join(models.Category).order_by(models.Category.name).all()
    planned = []
    for b in budgets:
        if b.amount is not None:
            anchor = "amount"
            amount = Decimal(b.amount)
            percentage = (amount / budget_base * 100) if budget_base > 0 else Decimal(0)
        else:
            anchor = "percentage"
            percentage = Decimal(b.percentage or 0)
            amount = budget_base * percentage / 100
        planned.append((b, anchor, percentage, amount))

    # Debt payments come out of everything that isn't protected - the
    # flexible budgets and the unbudgeted savings - by the same factor.
    debt_lines = payoff.get_debt_for_month(db, start, rate)
    # What was really paid toward old balances wins over the plan when it is more:
    # money used to clear debt this month can't be spent too.
    if start <= date.today():
        paid = payoff.get_paid_down_in_month(db, start, end, rate)
        planned_by_card = {d.card_id: d for d in debt_lines}
        for card_id, actual in paid.items():
            plan_line = planned_by_card.get(card_id)
            if plan_line is None or actual.amount > plan_line.amount:
                planned_by_card[card_id] = actual
        debt_lines = sorted(planned_by_card.values(), key=lambda d: d.card_name)
    total_debt = sum((d.amount for d in debt_lines), Decimal(0))
    debt_from_extra = min(total_debt, extra)
    debt_for_budgets = total_debt - debt_from_extra
    protected_total = sum((a for b, _, _, a in planned if b.is_protected), Decimal(0))
    pool = budget_base - protected_total
    if debt_for_budgets <= 0:
        factor, shortfall = Decimal(1), Decimal(0)
    elif pool <= 0:
        factor, shortfall = Decimal(0), debt_for_budgets
    else:
        factor = max(pool - debt_for_budgets, Decimal(0)) / pool
        shortfall = max(debt_for_budgets - pool, Decimal(0))

    lines: List[schemas.BudgetLine] = []
    budgeted_ids = set()
    for b, anchor, percentage, amount in planned:
        adjusted = amount if b.is_protected else amount * factor
        spent = spending.get(b.category_id, Decimal(0))
        budgeted_ids.add(b.category_id)
        lines.append(schemas.BudgetLine(
            id=b.id,
            category_id=b.category_id,
            category_name=b.category.name,
            category_color=b.category.color,
            category_icon=b.category.icon,
            anchor=anchor,
            is_protected=bool(b.is_protected),
            percentage=_q(percentage),
            amount=_q(amount),
            adjusted_amount=_q(adjusted),
            spent=_q(spent),
            remaining=_q(adjusted - spent),
        ))

    total_budgeted = sum((l.adjusted_amount for l in lines), Decimal(0))
    total_spent = sum((l.spent for l in lines), Decimal(0))
    unbudgeted_spent = sum(
        (v for k, v in spending.items() if k not in budgeted_ids), Decimal(0)
    )

    return schemas.BudgetOverview(
        month=start.strftime("%Y-%m"),
        settings=schemas.BudgetSettingsResponse.model_validate(settings),
        income_entries=income_entries,
        income_received=_q(received),
        pending_income=pending_income,
        pending_income_crc=_q(sum((e.amount_crc for e in pending_income), Decimal(0))),
        income_base=_q(base),
        lines=lines,
        debt_lines=debt_lines,
        total_debt=_q(total_debt),
        reduction_percentage=_q((1 - factor) * 100),
        debt_shortfall=_q(shortfall),
        total_budgeted=_q(total_budgeted),
        total_percentage=_q(total_budgeted / budget_base * 100) if budget_base > 0 else _q(
            sum((l.percentage for l in lines), Decimal(0))
        ),
        total_spent=_q(total_spent),
        unbudgeted=_q(budget_base - debt_for_budgets - total_budgeted),
        budget_base=_q(budget_base),
        regular_received=_q(regular_received),
        extra_received=_q(extra_received),
        extra_income=_q(extra),
        debt_from_extra=_q(debt_from_extra),
        debt_from_budgets=_q(debt_for_budgets),
        others_to_pay=_q(others_to_pay),
        unbudgeted_spent=_q(unbudgeted_spent),
        card_cycles=card_cycles,
        spent_by_cycle=_q(spent_by_cycle),
        spent_by_month=_q(spent_by_month),
    )
