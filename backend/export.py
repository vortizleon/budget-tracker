"""A financial snapshot of everything in the app, to hand to someone (or an AI
assistant) for advice.

Built from the same numbers the app shows: statements (the bank's own record),
what each card owes now, the cost of the debt, income, budgets, spending trends,
Tasa Cero installments and payoff plans. Account and card numbers, IBANs and
the account holder's name are never included - cards are identified only by the
name given in the app. Individual transactions and merchant names are left out unless
asked for.

It opens with instructions for the assistant (advisor_brief.py): the person picks what
they want help with, in order of priority, and the brief tells the assistant how an
experienced analyst works through it. key_figures computes the ratios an analyst looks
at first, so the assistant starts from the app's numbers instead of its own arithmetic.
"""
import json
from datetime import date, datetime, timedelta
from decimal import Decimal
from typing import Any, Dict, List, Optional

from sqlalchemy.orm import Session

from . import advisor_brief, analytics, budgets, debt, forecast, insights, models

GLOSSARY = [
    "CRC = Costa Rican colones, USD = US dollars. Card balances are kept separately per currency; "
    "each is paid in its own currency. USD amounts are converted to CRC with the exchange rate below.",
    "Pago de contado = the amount that, paid by the due date, avoids all interest. Pago mínimo = the minimum payment; "
    "paying only it means interest on the whole balance.",
    "Tasa Cero = a 0% installment plan (cuotas) at a merchant; it is not interest-bearing debt but is a fixed monthly commitment.",
    "'Owed now' is an estimate: statement balance - payments since the cut + purchases since the cut. "
    "Points redeemed are a credit applied on a later statement and are not counted as payments.",
    "Interest charged is what the bank billed in the last cycle; 'projected' is a month of interest at today's balance (annual rate / 12).",
    "Spending = purchases (card and debit), in colones with USD converted. Card payments, transfers and charges paid for "
    "someone else are not spending. Income is what the person logged by hand; 'extra' income (aguinaldo, bonuses, money "
    "paid back) is on top of the regular salary.",
    "Health-check status: OK = within the rule of thumb, watch = getting close, ACT = needs attention, unknown = no data.",
]

# Health-check thresholds: (good if <= / >= first, watch up to the second, else act).
# Common rules of thumb, deliberately simple so the person can follow them.
ABOUT_MAX_CHARS = 2000


def _n(value: Any) -> Optional[float]:
    return None if value is None else round(float(value), 2)


def _d(value: Any) -> Optional[str]:
    return value.isoformat() if value is not None else None


def _pct(part: Any, whole: Any) -> Optional[float]:
    if part is None or not whole:
        return None
    return round(float(part) / float(whole) * 100, 1)


def _status(value: Optional[float], good: float, watch: float, higher_is_better: bool = False) -> str:
    """good / watch / act against two thresholds; unknown when there is no value."""
    if value is None:
        return "unknown"
    if higher_is_better:
        return "good" if value >= good else "watch" if value >= watch else "act"
    return "good" if value <= good else "watch" if value <= watch else "act"


def _about(about: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """What the person told the export page that the app can't know (all optional)."""
    about = about or {}
    savings = about.get("savings_available_crc")
    try:
        savings = round(float(savings), 2) if savings not in (None, "") else None
    except (TypeError, ValueError):
        savings = None
    if savings is not None and savings < 0:
        savings = None
    text = lambda key: (str(about.get(key) or "").strip()[:ABOUT_MAX_CHARS] or None)
    return {"savings_available_crc": savings, "other_debts": text("other_debts"), "notes": text("notes")}


def build_snapshot(db: Session, include_transactions: bool = False, today: Optional[date] = None,
                   focus: Optional[List[str]] = None, language: str = "en",
                   about: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    today = today or date.today()
    settings = budgets.get_settings(db)
    rate = Decimal(settings.usd_to_crc_rate)
    about_me = _about(about)
    to_crc = lambda amount, currency: Decimal(amount or 0) * (rate if currency == "USD" else 1)

    # ---- income -------------------------------------------------------------------
    since = today - timedelta(days=185)
    income_rows = (db.query(models.IncomeEntry).filter(models.IncomeEntry.date >= since,
                                                       models.IncomeEntry.pending == False)
                   .order_by(models.IncomeEntry.date).all())
    year_rows = (db.query(models.IncomeEntry).filter(models.IncomeEntry.date >= today - timedelta(days=365),
                                                     models.IncomeEntry.date <= today,
                                                     models.IncomeEntry.pending == False).all())
    to_collect = db.query(models.IncomeEntry).filter(models.IncomeEntry.pending == True).all()
    income = {
        "expected_monthly_income_crc": _n(settings.expected_monthly_income),
        "regular_last_12_months_crc": _n(sum((to_crc(i.amount, i.currency) for i in year_rows if not i.is_extra), Decimal(0))),
        "extra_last_12_months_crc": _n(sum((to_crc(i.amount, i.currency) for i in year_rows if i.is_extra), Decimal(0))),
        "money_others_owe_me_crc": _n(sum((to_crc(i.amount, i.currency) for i in to_collect), Decimal(0))),
        "logged_last_6_months": [
            {"date": _d(i.date), "amount": _n(i.amount), "currency": i.currency,
             "kind": "extra" if i.is_extra else "regular", "description": i.description}
            for i in income_rows
        ],
    }

    # ---- debt: summary, per-card position, statements -----------------------------
    cod = debt.get_cost_of_debt(db)
    positions = {p.card_id: p for p in debt.get_positions(db, today)}
    latest = {st.card_id: st for st in debt.latest_statements(db) if st.card_id is not None}
    terms_by_card = {c.card_id: c for c in cod.cards} if cod.has_data else {}
    used_total, limit_total = Decimal(0), Decimal(0)
    cards_owing, cards_with_limit, odd_limits = 0, 0, []

    cards = []
    for card in db.query(models.Card).filter(models.Card.is_active == True).order_by(models.Card.id).all():
        entry: Dict[str, Any] = {
            "name": card.name, "type": card.card_type, "bank": card.bank,
            "statement_cut_day": card.cutoff_day, "payment_due_day": card.payment_due_day,
        }
        st = latest.get(card.id)
        if st:
            entry["latest_statement"] = {
                "period": st.period, "cut_date": _d(st.cut_date), "pay_by": _d(st.cash_due_date),
                "balance_crc": _n(st.closing_balance_crc), "balance_usd": _n(st.closing_balance_usd),
                "minimum_payment_crc": _n(st.min_payment_crc), "minimum_payment_usd": _n(st.min_payment_usd),
                "pay_in_full_crc": _n(st.cash_payment_crc), "pay_in_full_usd": _n(st.cash_payment_usd),
                "interest_charged_crc": _n(st.interest_crc), "interest_charged_usd": _n(st.interest_usd),
                "insurance_and_optional_crc": _n(st.insurance_crc), "insurance_and_optional_usd": _n(st.insurance_usd),
                "interest_rate_crc_pct": _n(st.apr_crc), "interest_rate_usd_pct": _n(st.apr_usd),
                "points_earned": _n(st.points_assigned),
                "needs_review": st.status != "ok",
                "zero_rate_installments": [
                    {"merchant": f.merchant, "currency": f.currency, "monthly": _n(f.installment_amount),
                     "payment": f"{f.installment_number} of {f.installments_total}", "ends": _d(f.end_date)}
                    for f in st.financing_lines
                ],
            }
        pos = positions.get(card.id)
        if pos:
            entry["position_now"] = {
                "status": pos.status, "days_until_due": pos.days_left,
                "owed_now_crc": _n(pos.balance_now_crc), "owed_now_usd": _n(pos.balance_now_usd),
                "paid_since_statement_crc": _n(pos.payments_since_crc), "paid_since_statement_usd": _n(pos.payments_since_usd),
                "purchases_since_statement_crc": _n(pos.purchases_since_crc), "purchases_since_statement_usd": _n(pos.purchases_since_usd),
                "points_redeemed_since_crc": _n(pos.rewards_since_crc),
                "still_to_pay_in_full_crc": _n(pos.remaining_cash_crc), "still_to_pay_in_full_usd": _n(pos.remaining_cash_usd),
                "minimum_left_crc": _n(pos.remaining_min_crc), "minimum_left_usd": _n(pos.remaining_min_usd),
            }
        terms = terms_by_card.get(card.id)
        if terms:
            entry["terms"] = {
                "annual_rate_crc_pct": _n(terms.apr_crc), "annual_rate_usd_pct": _n(terms.apr_usd),
                "monthly_insurance_and_services_crc": _n(terms.insurance_crc),
                "installment_transfer_fee_pct": _n(terms.installment_fee_pct),
                "installment_transfer_months": terms.installment_months,
                "interest_if_next_statement_not_paid_in_full_crc": _n(terms.interest_if_not_paid_crc),
                "terms_last_verified": _d(terms.terms_verified_on), "terms_source": terms.terms_source,
            }
        owed = None
        if pos:
            owed = max(to_crc(pos.balance_now_crc, "CRC") + to_crc(pos.balance_now_usd, "USD"), Decimal(0))
        elif st:
            owed = max(to_crc(st.closing_balance_crc, "CRC") + to_crc(st.closing_balance_usd, "USD"), Decimal(0))
        # One limit per card: the statement's, else the one typed in the app.
        if st and st.credit_limit:
            limit, shown = to_crc(st.credit_limit, st.limit_currency), (st.credit_limit, st.limit_currency)
        elif card.credit_limit_crc or card.credit_limit_usd:
            limit = to_crc(card.credit_limit_crc, "CRC") if card.credit_limit_crc else to_crc(card.credit_limit_usd, "USD")
            shown = (card.credit_limit_crc, "CRC") if card.credit_limit_crc else (card.credit_limit_usd, "USD")
        else:
            limit = None
        if owed:
            cards_owing += 1
            if limit:
                used = _pct(owed, limit)
                entry["credit_limit"] = {"amount": _n(shown[0]), "currency": shown[1], "used_pct": used}
                used_total += owed
                limit_total += limit
                cards_with_limit += 1
                if used > 100:
                    odd_limits.append(card.name)
        plan = db.query(models.CardPayoffPlan).filter(models.CardPayoffPlan.card_id == card.id).first()
        if plan:
            entry["payoff_plan"] = {
                "balance_as_of": _d(plan.balance_as_of),
                "balance_crc": _n(plan.balance_crc), "balance_usd": _n(plan.balance_usd),
                "planned_monthly_payment_crc": _n(plan.monthly_payment_crc), "planned_monthly_payment_usd": _n(plan.monthly_payment_usd),
            }
        cards.append(entry)

    history = []
    for st in db.query(models.Statement).order_by(models.Statement.period, models.Statement.account_last4).all():
        history.append({
            "period": st.period, "card": st.card.name if st.card else "(unlinked card)",
            "balance_crc": _n(st.closing_balance_crc), "balance_usd": _n(st.closing_balance_usd),
            "purchases_crc": _n(st.purchases_crc), "purchases_usd": _n(st.purchases_usd),
            "paid_crc": _n(st.payments_crc), "paid_usd": _n(st.payments_usd),
            "interest_crc": _n(st.interest_crc), "interest_usd": _n(st.interest_usd),
            "insurance_crc": _n(st.insurance_crc), "insurance_usd": _n(st.insurance_usd),
        })

    payments = [
        {"date": _d(p.date), "card": p.card_name, "amount": _n(p.amount), "currency": p.currency}
        for p in debt.list_payments(db, limit=40)
        if p.date >= today - timedelta(days=365)
    ]

    # ---- Tasa Cero plans created in the app ---------------------------------------
    installments = []
    for plan in db.query(models.InstallmentPlan).all():
        future = [t for t in plan.transactions if t.date > today]
        if not future:
            continue
        installments.append({
            "description": plan.description, "currency": plan.currency, "card": plan.card.name if plan.card else None,
            "monthly": _n(future[0].amount), "remaining_payments": len(future),
            "remaining_total": _n(sum(t.amount for t in future)), "last_payment": _d(max(t.date for t in future)),
        })

    # ---- spending -----------------------------------------------------------------
    trends = [{"month": t.month, "total_crc": _n(t.total_crc), "total_usd": _n(t.total_usd)}
              for t in analytics.get_monthly_trends(db, months_back=6)]
    by_category = []
    first_of_month = today.replace(day=1)
    for back in range(3, -1, -1):          # three full months plus the current one
        start = (first_of_month - timedelta(days=31 * back)).replace(day=1) if back else first_of_month
        end = (start.replace(day=28) + timedelta(days=4)).replace(day=1) - timedelta(days=1)
        month = {"month": start.strftime("%Y-%m"), "crc": [], "usd": []}
        for cur in ("CRC", "USD"):
            rows = analytics.get_spending_by_category(db, start_date=start, end_date=min(end, today), currency=cur)
            month[cur.lower()] = [{"category": r.category_name, "total": _n(r.total_amount)} for r in rows]
        by_category.append(month)

    overview = budgets.get_overview(db, today.strftime("%Y-%m"))
    budget_section = {
        "month": overview.month, "income_used_for_budgets_crc": _n(overview.income_base),
        "total_budgeted_crc": _n(overview.total_budgeted), "total_spent_crc": _n(overview.total_spent),
        "card_debt_payments_planned_crc": _n(overview.total_debt),
        "unbudgeted_crc": _n(overview.unbudgeted),
        "categories": [
            {"category": l.category_name, "budget_crc": _n(l.adjusted_amount), "spent_crc": _n(l.spent),
             "locked": l.is_protected}
            for l in overview.lines
        ],
    }

    subscriptions = [
        {"name": s.name, "amount": _n(s.amount), "currency": s.currency, "billing_day": s.billing_day}
        for s in db.query(models.Subscription).filter(models.Subscription.is_active == True).all()
    ]

    # ---- habits (last 90 days) and cash flow by month -------------------------------
    habits_start = today - timedelta(days=89)
    ins = insights.get_insights(db, habits_start, today)
    habits: Dict[str, Any] = {
        "period": f"{_d(ins.start_date)} to {_d(ins.end_date)}",
        "total_spent_crc": _n(ins.total), "previous_same_length_period_crc": _n(ins.previous_total),
        "purchases": ins.count, "average_purchase_crc": _n(ins.average_ticket),
        "daily_average_crc": _n(ins.daily_average), "weekend_share_pct": _n(ins.weekend_share * 100),
        "small_purchases": {"under_crc": _n(ins.small_threshold), "count": ins.small_count, "total_crc": _n(ins.small_total)},
        "by_category": [
            {"category": c.name, "spent_crc": _n(c.amount), "previous_period_crc": _n(c.previous_amount),
             "change_pct": _pct(c.amount - c.previous_amount, c.previous_amount), "purchases": c.count}
            for c in ins.categories
        ],
        "recurring_charges_count": len(ins.recurring),
        "recurring_charges_monthly_crc": _n(sum((r.monthly for r in ins.recurring), Decimal(0))),
    }
    if include_transactions:   # merchant names only when the person asked to share them
        habits["recurring_charges"] = [
            {"merchant": r.name, "monthly_crc": _n(r.monthly), "yearly_crc": _n(r.yearly), "months_seen": r.months,
             "last_charge": _d(r.last_date)} for r in ins.recurring]
        habits["frequent_places"] = [
            {"merchant": m.name, "visits": m.visits, "total_crc": _n(m.total), "per_month_crc": _n(m.per_month)}
            for m in ins.frequent]
        habits["largest_purchases"] = [{"merchant": p.name, "date": _d(p.date), "amount_crc": _n(p.amount)}
                                       for p in ins.largest]

    current_month = today.strftime("%Y-%m")
    cash_flow = [
        {"month": m.month, "income_crc": _n(m.income), "income_is_the_expected_amount": m.income_estimated,
         "spent_crc": _n(m.spent), "left_crc": _n(m.income - m.spent),
         "saved_pct": _pct(m.income - m.spent, m.income), "month_in_progress": m.month == current_month}
        for m in ins.months
    ]

    # ---- where this month and the next ones are headed ------------------------------
    fc = forecast.get_month_forecast(db, today)
    this_month = {
        "month": fc.month, "day": fc.days_elapsed, "days_in_month": fc.days_in_month,
        "months_of_history_used": fc.history_months,
        "income_for_the_month_crc": _n(fc.income_base), "card_debt_payments_planned_crc": _n(fc.total_debt),
        "spent_so_far_crc": _n(fc.spent_so_far), "projected_spending_crc": _n(fc.projected_spend),
        "projected_range_crc": [_n(fc.projected_low), _n(fc.projected_high)],
        "projected_left_at_month_end_crc": _n(fc.projected_left),
        "safe_to_spend_rest_of_month_crc": _n(fc.safe_to_spend), "safe_per_day_crc": _n(fc.safe_per_day),
        "typical_month_spending_crc": _n(fc.typical_total), "last_month_spending_crc": _n(fc.last_month_total),
        "categories_over_or_at_risk": [
            {"category": l.category_name, "status": l.status, "budget_crc": _n(l.budget), "projected_crc": _n(l.projected)}
            for l in fc.lines if l.status in ("over", "at_risk")
        ],
    }
    horizon = today + timedelta(days=30)
    upcoming = [
        {"date": _d(u.date), "kind": u.kind,
         "name": u.name if include_transactions or u.kind != "recurring" else "(recurring charge)",
         "amount_crc": _n(u.amount), "detail": u.detail, "minimum_crc": _n(u.minimum)}
        for u in fc.upcoming if u.date <= horizon
    ]
    outlook = [
        {"month": o.month, "income_crc": _n(o.income), "typical_spending_crc": _n(o.typical_spend),
         "tasa_cero_cuotas_crc": _n(o.cuotas), "card_debt_payments_crc": _n(o.debt), "left_crc": _n(o.left),
         "cuotas_ending": o.cuotas_ending}
        for o in fc.outlook
    ]

    # ---- key figures: the ratios an analyst looks at first ---------------------------
    full = [m for m in ins.months if m.month != current_month][-3:]
    avg_income = sum((m.income for m in full), Decimal(0)) / len(full) if full else None
    avg_spent = sum((m.spent for m in full), Decimal(0)) / len(full) if full else None
    if not avg_income:
        avg_income = Decimal(settings.expected_monthly_income) if settings.expected_monthly_income else None
    surplus = avg_income - avg_spent if avg_income is not None and avg_spent is not None else None
    total_debt = cod.total_debt_crc if cod.has_data else None
    interest_last = cod.interest_crc if cod.has_data else None
    monthly_cost = cod.monthly_cost_crc if cod.has_data else None
    minimums = cod.minimum_payment_crc if cod.has_data else None
    subs_monthly = sum((to_crc(s.amount, s.currency) for s in
                        db.query(models.Subscription).filter(models.Subscription.is_active == True).all()), Decimal(0))
    savings = about_me["savings_available_crc"]

    saved_pct = _pct(surplus, avg_income)
    min_share = _pct(minimums, avg_income)
    cost_share = _pct(monthly_cost, avg_income)
    debt_months = round(float(total_debt) / float(avg_income), 1) if total_debt is not None and avg_income else None
    used_pct = _pct(used_total, limit_total)
    fund_months = round(savings / float(avg_spent), 1) if savings is not None and avg_spent else None
    health = [
        {"key": "savings_rate", "indicator": "Share of income left after spending (savings rate)", "value": saved_pct, "unit": "%",
         "target": ">= 15% (20% is better)", "status": _status(saved_pct, 15, 0, higher_is_better=True),
         "definition": "(average income - average purchases) / average income, last full months. Card interest "
                       "and insurance are not purchases, so they come out of this."},
        {"key": "minimums_vs_income", "indicator": "Minimum card payments vs income", "value": min_share, "unit": "%",
         "target": "<= 15%; above 30% is a heavy load", "status": _status(min_share, 15, 30),
         "definition": "Minimum payments on the latest statements (CRC + USD in colones) / average monthly income."},
        {"key": "debt_cost_vs_income", "indicator": "Interest and card insurance vs income", "value": cost_share, "unit": "%",
         "target": "0% - paying statements in full avoids it", "status": _status(cost_share, 1, 5),
         "definition": "Interest + insurance billed on the latest statements / average monthly income."},
        {"key": "debt_in_months_of_income", "indicator": "Card debt in months of income", "value": debt_months, "unit": "months",
         "target": "<= 1 (only the current month's purchases)", "status": _status(debt_months, 1, 3),
         "definition": "What the cards owe now / average monthly income."},
        {"key": "credit_used", "indicator": "Credit used vs limits", "value": used_pct, "unit": "%",
         "target": "<= 30%", "status": _status(used_pct, 30, 70),
         "definition": f"What the cards owe now / their credit limits ({cards_with_limit} of {cards_owing} cards "
                       "that owe something have a known limit)."},
        {"key": "interest_charged", "indicator": "Interest charged on the last statements", "value": _n(interest_last), "unit": "CRC",
         "target": "0", "status": "unknown" if interest_last is None else ("good" if interest_last == 0 else "act"),
         "definition": "Above 0 means at least one card carried a balance from the previous month."},
        {"key": "emergency_fund", "indicator": "Emergency fund", "value": fund_months, "unit": "months of spending",
         "target": "1 month to start, then 3-6", "status": _status(fund_months, 3, 1, higher_is_better=True),
         "definition": "Savings the person reported / average monthly purchases. Unknown if not reported."},
    ]
    key_figures = {
        "months_averaged": [m.month for m in full],
        "average_monthly_income_crc": _n(avg_income),
        "income_includes_expected_not_logged": any(m.income_estimated for m in full),
        "average_monthly_spending_crc": _n(avg_spent),
        "average_monthly_left_crc": _n(surplus),
        "card_debt_now_crc_equivalent": _n(total_debt),
        "minimum_payments_crc_equivalent": _n(minimums),
        "monthly_interest_and_insurance_crc": _n(monthly_cost),
        "yearly_cost_of_card_debt_if_unchanged_crc": _n(cod.yearly_cost_crc) if cod.has_data else None,
        "tasa_cero_still_to_bill_crc_equivalent": _n(cod.future_installments_crc) if cod.has_data else None,
        "fixed_bills_and_subscriptions_monthly_crc": _n(subs_monthly),
        "recurring_charges_monthly_crc": habits["recurring_charges_monthly_crc"],
        "savings_reported_crc": savings,
        "health_check": health,
    }
    missing = list(advisor_brief.MISSING_ALWAYS)
    if savings is not None:
        missing = [m for m in missing if not m.startswith("Savings and investments")]
    if about_me["other_debts"]:
        missing = [m for m in missing if not m.startswith("Other debts")]

    # ---- data quality notes --------------------------------------------------------
    notes = []
    review = db.query(models.Statement).filter(models.Statement.status != "ok").count()
    if review:
        notes.append(f"{review} imported statement(s) are flagged 'needs review' - their figures may be incomplete.")
    if not history:
        notes.append("No bank statements imported, so interest, fees and exact balances are missing.")
    unassigned = (db.query(models.Transaction)
                  .filter(models.Transaction.card_id.is_(None), models.Transaction.date >= today - timedelta(days=60),
                          models.Transaction.transaction_type == "purchase", models.Transaction.excluded == False).count())
    if unassigned:
        notes.append(f"{unassigned} purchase(s) in the last 60 days aren't linked to any card.")
    last = db.query(models.Transaction.date).filter(models.Transaction.gmail_message_id.isnot(None)) \
        .order_by(models.Transaction.date.desc()).first()
    if last:
        notes.append(f"Latest synced bank-email transaction: {last[0].isoformat()}.")
    if not income_rows:
        notes.append("No income logged in the last 6 months; income figures use the expected monthly income, if set.")
    elif any(m.income_estimated for m in full):
        notes.append("Some months have no income logged; those months use the expected monthly income.")
    stale = [c.name for c in terms_by_card.values()
             if c.terms_verified_on and (today - c.terms_verified_on).days > 120]
    if stale:
        notes.append(f"Card terms (rates, insurance) not verified in over 4 months: {', '.join(stale)}.")
    if odd_limits:
        notes.append(f"The credit limit looks wrong (less than what is owed) for: {', '.join(odd_limits)}.")
    if fc.history_months < 3:
        notes.append(f"Only {fc.history_months} full month(s) of history: averages and the forecast are rough.")

    snapshot: Dict[str, Any] = {
        "generated_on": today.isoformat(),
        "usd_to_crc_rate": _n(rate),
        "instructions_for_the_assistant": advisor_brief.build(focus or [], language),
        "about_me": about_me,
        "key_figures": key_figures,
        "missing_information": missing,
        "glossary": GLOSSARY,
        "income": income,
        "cash_flow_by_month": cash_flow,
        "debt_summary": {
            "statement_period": cod.period,
            "total_debt_now_crc_equivalent": _n(cod.total_debt_crc),
            "owed_now_crc": _n(cod.debt_crc), "owed_now_usd": _n(cod.debt_usd),
            "total_at_statement_crc_equivalent": _n(cod.statement_debt_crc),
            "paid_since_statements_crc_equivalent": _n(cod.paid_since_crc),
            "interest_charged_last_cycle_crc_equivalent": _n(cod.interest_crc),
            "insurance_and_optional_last_cycle_crc": _n(cod.insurance_crc),
            "monthly_cost_last_statement_crc": _n(cod.monthly_cost_crc),
            "projected_monthly_interest_at_todays_balance_crc": _n(cod.projected_interest_crc),
            "yearly_cost_if_unchanged_crc": _n(cod.yearly_cost_crc),
            "cost_share_of_income_pct": _n(cod.cost_share_of_income * 100) if cod.cost_share_of_income is not None else None,
            "weighted_average_rate_pct": _n(cod.average_rate),
            "highest_rate_currency": cod.highest_rate_currency,
            "rate_crc_pct": _n(cod.apr_crc), "rate_usd_pct": _n(cod.apr_usd),
            "minimum_payments_crc_equivalent": _n(cod.minimum_payment_crc),
            "share_of_minimum_that_is_only_interest_pct": _n(cod.interest_share_of_minimum * 100) if cod.interest_share_of_minimum is not None else None,
            "zero_rate_installments_still_to_bill_crc_equivalent": _n(cod.future_installments_crc),
        } if cod.has_data else None,
        "cards": cards,
        "statement_history": history,
        "payments_reported_last_12_months": payments,
        "zero_rate_installment_plans": installments,
        "this_month_forecast": this_month,
        "upcoming_payments_next_30_days": upcoming,
        "next_months_outlook": outlook,
        "spending_habits_last_90_days": habits,
        "monthly_spending_totals": trends,
        "spending_by_category": by_category,
        "budget_this_month": budget_section,
        "subscriptions": subscriptions,
        "data_notes": notes,
    }

    if include_transactions:
        rows = (db.query(models.Transaction).filter(models.Transaction.date >= today - timedelta(days=90))
                .order_by(models.Transaction.date.desc()).all())
        snapshot["transactions_last_90_days"] = [
            {"date": _d(t.date), "type": t.transaction_type, "amount": _n(t.amount), "currency": t.currency,
             "merchant": t.commerce_name, "category": t.category.name if t.category else None,
             "card": t.card.name if t.card else None}
            for t in rows
        ]
    return snapshot


# ---------------------------------------------------------------------------------
# Output formats
# ---------------------------------------------------------------------------------

def to_json(snapshot: Dict[str, Any]) -> str:
    return json.dumps(snapshot, indent=2, ensure_ascii=False)


def _cell(v: Any) -> str:
    if v is None:
        return "-"
    if isinstance(v, bool):
        return "yes" if v else "no"
    if isinstance(v, float):
        return f"{v:,.2f}"
    if isinstance(v, list):
        return ", ".join(_cell(x) for x in v) if v else "-"
    return str(v)


def _table(rows: List[Dict[str, Any]], columns: Optional[List[str]] = None) -> str:
    if not rows:
        return "_none_\n"
    cols = columns or list(rows[0].keys())
    out = ["| " + " | ".join(c.replace("_", " ") for c in cols) + " |", "|" + "---|" * len(cols)]
    for r in rows:
        out.append("| " + " | ".join(_cell(r.get(c)) for c in cols) + " |")
    return "\n".join(out) + "\n"


def _kv(d: Dict[str, Any]) -> str:
    return "\n".join(f"- **{k.replace('_', ' ')}**: {_cell(v)}" for k, v in d.items() if v is not None) + "\n"


def _brief(b: Dict[str, Any]) -> List[str]:
    out = ["## Instructions for the assistant\n", b["role"], "",
           f"**Answer in {b['answer_language']}.** {b['priority']}", "", "### Ground rules\n"]
    out.extend(f"- {r}" for r in b["ground_rules"])
    out.append("\n### Step 1 - General check-up (always first)\n")
    out.extend(f"{i}. {r}" for i, r in enumerate(b["step_1_checkup"], 1))
    for n, area in enumerate(b["focus_areas"], 2):
        out.append(f"\n### Step {n} - Focus: {area['title']}\n")
        out.append(f"Goal: {area['goal']}\n")
        out.extend(f"{i}. {r}" for i, r in enumerate(area["steps"], 1))
    out.append("\n### Priority ladder (the usual order of a sound plan)\n")
    out.extend(b["priority_ladder"])
    out.append("\n### Costa Rica context to keep in mind\n")
    out.extend(f"- {r}" for r in b["costa_rica_context"])
    out.append("\n### What to send back\n")
    out.extend(b["output_format"])
    return out


_STATUS = {"good": "OK", "watch": "watch", "act": "ACT", "unknown": "unknown"}


def to_markdown(s: Dict[str, Any]) -> str:
    out = [f"# Personal finance snapshot - {s['generated_on']}", ""]
    out.append("Exported from my budget tracker so you can help me organize my finances. Amounts are in colones (CRC) "
               f"and dollars (USD); USD is converted at ₡{s['usd_to_crc_rate']:,.2f} per dollar. "
               "No account numbers or personal identifiers are included.\n")
    out.extend(_brief(s["instructions_for_the_assistant"]))

    a = s["about_me"]
    out.append("\n## About me (what the app doesn't know)\n")
    out.append(f"- **Savings available now (CRC)**: {_cell(a['savings_available_crc']) if a['savings_available_crc'] is not None else 'not reported'}")
    out.append(f"- **Other debts not in the app**: {a['other_debts'] or 'not reported'}")
    out.append(f"- **Other context**: {a['notes'] or 'not reported'}")

    k = s["key_figures"]
    out.append("\n## Key figures\n")
    out.append(_kv({key: v for key, v in k.items() if key != "health_check"}))
    out.append("\n### Health check\n")
    out.append(_table([{**h, "status": _STATUS[h["status"]]} for h in k["health_check"]],
                      ["indicator", "value", "unit", "target", "status", "definition"]))

    out.append("\n## Missing information (ask me if it matters)\n")
    out.extend(f"- {m}" for m in s["missing_information"])
    out.append("\n## Definitions\n")
    out.extend(f"- {g}" for g in GLOSSARY)

    inc = s["income"]
    out.append("\n## Income\n")
    out.append(_kv({key: v for key, v in inc.items() if key != "logged_last_6_months"}))
    out.append("Logged in the last 6 months:\n")
    out.append(_table(inc["logged_last_6_months"]))
    out.append("\n## Cash flow by month (income vs purchases)\n")
    out.append(_table(s["cash_flow_by_month"]))

    out.append("\n## Debt summary\n")
    out.append(_kv(s["debt_summary"]) if s["debt_summary"] else "_No statements imported yet._\n")

    out.append("\n## Cards\n")
    sections = (("latest_statement", "Latest statement"), ("position_now", "Where it stands now"),
                ("terms", "Terms (rates, insurance, fees)"), ("credit_limit", "Credit limit"),
                ("payoff_plan", "Payoff plan"))
    for c in s["cards"]:
        out.append(f"### {c['name']}\n")
        out.append(_kv({key: v for key, v in c.items() if key not in dict(sections) and key != "name"}))
        for key, title in sections:
            if c.get(key):
                body = {kk: v for kk, v in c[key].items() if kk != "zero_rate_installments"}
                out.append(f"**{title}**\n")
                out.append(_kv(body))
                if key == "latest_statement" and c[key]["zero_rate_installments"]:
                    out.append("Zero-rate installments on this statement:\n")
                    out.append(_table(c[key]["zero_rate_installments"]))

    out.append("\n## Statement history (what each month cost)\n")
    out.append(_table(s["statement_history"]))
    out.append("\n## Payments I reported (last 12 months)\n")
    out.append(_table(s["payments_reported_last_12_months"]))
    out.append("\n## Zero-rate (Tasa Cero) plans still running\n")
    out.append(_table(s["zero_rate_installment_plans"]))

    f = s["this_month_forecast"]
    out.append(f"\n## This month so far ({f['month']}) and where it is headed\n")
    out.append(_kv({key: v for key, v in f.items() if key != "categories_over_or_at_risk"}))
    if f["categories_over_or_at_risk"]:
        out.append("Categories over budget or at risk:\n")
        out.append(_table(f["categories_over_or_at_risk"]))
    out.append("\n## Payments coming up (next 30 days)\n")
    out.append(_table(s["upcoming_payments_next_30_days"]))
    out.append("\n## Next months outlook\n")
    out.append(_table(s["next_months_outlook"]))

    h = s["spending_habits_last_90_days"]
    out.append("\n## Spending habits (last 90 days, CRC equivalent)\n")
    lists = ("by_category", "recurring_charges", "frequent_places", "largest_purchases", "small_purchases")
    out.append(_kv({key: v for key, v in h.items() if key not in lists}))
    sp = h["small_purchases"]
    out.append(f"- **small purchases**: {sp['count']} under ₡{_cell(sp['under_crc'])}, ₡{_cell(sp['total_crc'])} in total\n")
    out.append("By category, compared with the previous 90 days:\n")
    out.append(_table(h["by_category"]))
    for key, title in (("recurring_charges", "Recurring charges"), ("frequent_places", "Places I go often"),
                       ("largest_purchases", "Largest purchases")):
        if key in h:
            out.append(f"{title}:\n")
            out.append(_table(h[key]))

    out.append("\n## Spending by month\n")
    out.append("Monthly totals (all cards and accounts, purchases only):\n")
    out.append(_table(s["monthly_spending_totals"]))
    for m in s["spending_by_category"]:
        out.append(f"\n**{m['month']}** by category\n")
        out.append("CRC:\n")
        out.append(_table(m["crc"]))
        out.append("USD:\n")
        out.append(_table(m["usd"]))

    b = s["budget_this_month"]
    out.append(f"\n## Budget for {b['month']}\n")
    out.append(_kv({key: v for key, v in b.items() if key not in ("categories", "month")}))
    out.append(_table(b["categories"]))

    out.append("\n## Fixed bills and subscriptions\n")
    out.append(_table(s["subscriptions"]))

    if "transactions_last_90_days" in s:
        out.append("\n## Transactions (last 90 days)\n")
        out.append(_table(s["transactions_last_90_days"]))

    out.append("\n## Data notes\n")
    out.extend(f"- {n}" for n in s["data_notes"]) if s["data_notes"] else out.append("_None._")
    out.append("\n---\n")
    out.append("Now follow the instructions at the top: start with the general check-up, then the focus areas in "
               "order, and answer in the format asked for.")
    return "\n".join(out) + "\n"
