"""Save parsed statements to the database (upload and re-parse)."""
import dataclasses
import json
import logging
import re
from datetime import date, timedelta
from decimal import Decimal
from typing import List, Optional

from sqlalchemy.orm import Session

from . import card_terms, crud, models, statement_parser as sp

logger = logging.getLogger(__name__)

# amounts key in the parser -> column prefix on Statement
_AMOUNT_COLUMNS = {
    "previous_balance": "previous_balance", "purchases_total": "purchases",
    "payments_total": "payments", "interest_charged": "interest",
    "voluntary_total": "insurance", "other_charges_total": "other_charges",
    "min_payment": "min_payment", "cash_payment": "cash_payment",
    "closing_balance": "closing_balance", "apr": "apr",
}


def find_card(db: Session, parsed: sp.ParsedStatement):
    """The app's card for this statement: matched by the last 4 digits of the
    card number (as in the movements) or of the account number."""
    candidates = set(parsed.card_last4s) | {parsed.account_last4}
    cards = db.query(models.Card).filter(models.Card.last_four.in_(candidates)).all()
    # Prefer a match on a real card number over the account number.
    for card in cards:
        if card.last_four in parsed.card_last4s:
            return card
    return cards[0] if cards else None


def ensure_card(db: Session, parsed: sp.ParsedStatement) -> models.Card:
    """The card for this statement, created from the statement's own details
    (bank, brand, limit, cut-off and due day) when the app doesn't have it yet."""
    card = find_card(db, parsed)
    if card is None:
        card = models.Card(
            name=f"{parsed.bank} {parsed.brand}".strip(),
            last_four=(parsed.card_last4s or [parsed.account_last4])[0],
            card_type="credit", bank=parsed.bank,
            credit_limit_usd=parsed.credit_limit if parsed.limit_currency == "USD" else None,
            credit_limit_crc=parsed.credit_limit if parsed.limit_currency == "CRC" else None,
            cutoff_day=parsed.cut_date.day if parsed.cut_date else None,
            payment_due_day=parsed.cash_due_date.day if parsed.cash_due_date else None,
        )
        db.add(card)
        db.flush()
    return card


def store(db: Session, parsed: sp.ParsedStatement, raw_text: str) -> models.Statement:
    """Insert, or update the statement already stored for this account and month."""
    warnings = list(parsed.warnings)
    card = find_card(db, parsed)
    if card is None:
        warnings.append(
            f"No card in the app matches ••••{'/'.join(parsed.card_last4s) or parsed.account_last4} - "
            "set the card's last 4 digits in Cards so this statement links to it."
        )

    row = (
        db.query(models.Statement)
        .filter(models.Statement.bank == parsed.bank,
                models.Statement.account_last4 == parsed.account_last4,
                models.Statement.period == parsed.period)
        .first()
    )
    if row is None:
        row = models.Statement(bank=parsed.bank, account_last4=parsed.account_last4, period=parsed.period)
        db.add(row)

    row.card_id = card.id if card else None
    row.brand, row.loyalty_plan = parsed.brand, parsed.loyalty_plan
    row.card_last4s = ",".join(parsed.card_last4s)
    row.cut_date, row.min_due_date, row.cash_due_date = parsed.cut_date, parsed.min_due_date, parsed.cash_due_date
    row.limit_currency, row.credit_limit, row.available = parsed.limit_currency, parsed.credit_limit, parsed.available
    row.points_assigned = parsed.points_assigned
    for key, prefix in _AMOUNT_COLUMNS.items():
        for cur in ("CRC", "USD"):
            value = parsed.amounts[cur].get(key)
            if value is not None and key == "payments_total":
                value = abs(value)
            setattr(row, f"{prefix}_{cur.lower()}", value)
    # Rates and insurance go to the card terms file too, stamped as verified today.
    terms_problem = card_terms.record_statement(row, card.name if card else None)
    if terms_problem:
        warnings.append(terms_problem)
    row.status = "needs_review" if warnings else "ok"
    row.warnings_json = json.dumps(warnings)
    row.parser_version = sp.PARSER_VERSION
    row.raw_text = raw_text

    row.financing_lines.clear()
    for fl in parsed.financing_lines:
        row.financing_lines.append(models.StatementFinancingLine(
            merchant=fl.merchant, currency=fl.currency, total_amount=fl.total_amount,
            term_months=fl.term_months, annual_rate=fl.annual_rate, start_date=fl.start_date,
            end_date=fl.end_date, installment_amount=fl.installment_amount,
            installment_number=fl.installment_number, installments_total=fl.installments_total,
        ))
    return row


def import_movements(db: Session, parsed: sp.ParsedStatement, card: Optional[models.Card]) -> int:
    """Save the statement's purchase/payment lines as transactions (for people who
    don't use the Gmail sync). Idempotent: each line gets a stable key made of the
    statement and the line's position, so re-importing a PDF adds nothing twice.
    A line the app already has from elsewhere (a Gmail alert, typed by hand: same kind,
    amount and currency within a couple of days) is skipped too; each of those stands in
    for one line only. Returns how many were new."""
    if not parsed.movements:
        return 0
    lo = min(mv.date for mv in parsed.movements) - timedelta(days=_SAME_PURCHASE_DAYS)
    hi = max(mv.date for mv in parsed.movements) + timedelta(days=_SAME_PURCHASE_DAYS)
    # Not lines of other imported statements: two statements never list the same purchase.
    # Not matched by card either: the statement files every line under its main card, while
    # Gmail may have it on an additional card of the same account.
    others = [t for t in db.query(models.Transaction).filter(models.Transaction.date.between(lo, hi)).all()
              if not (t.gmail_message_id or "").startswith("statement:")]
    added = 0
    for n, mv in enumerate(parsed.movements, start=1):
        # gmail_message_id is the table's unique "where did this come from" key.
        key = f"statement:{parsed.bank}:{parsed.account_last4}:{parsed.period}:{n}"
        if (db.query(models.Transaction.id).filter(models.Transaction.gmail_message_id == key).first()
                or crud.note_resurfaced(db, key)):
            continue
        twin = next((t for t in others if t.transaction_type == mv.kind and t.currency == mv.currency
                     and Decimal(str(t.amount)) == mv.amount
                     and abs((t.date - mv.date).days) <= _SAME_PURCHASE_DAYS), None)
        if twin is not None:
            others.remove(twin)
            continue
        category_id = (crud.match_category_rule(db, mv.merchant) or (card.default_category_id if card else None)
                       if mv.kind == "purchase" else None)
        db.add(models.Transaction(
            date=mv.date, amount=mv.amount, currency=mv.currency, commerce_name=mv.merchant,
            transaction_type=mv.kind, card_id=card.id if card else None, category_id=category_id,
            gmail_message_id=key, description=f"Imported from {parsed.bank} statement {parsed.period}",
        ))
        added += 1
    db.commit()
    return added


def import_pdf_with_transactions(db: Session, pdf_bytes: bytes):
    """import_pdf, plus the statement's purchases and payments as transactions.
    Creates the card from the statement if the app has none for it yet."""
    raw_text, parsed = sp.parse_pdf(pdf_bytes)
    rows, added = [], 0
    try:
        for p in parsed:
            ensure_card(db, p)
            row = store(db, p, raw_text)
            db.flush()
            added += import_movements(db, p, row.card)
            rows.append(row)
        db.commit()
    except Exception:
        # All or nothing: no card, statement or transaction from a half-read file.
        db.rollback()
        logger.exception("Saving an imported statement failed")
        raise sp.StatementError("We couldn't read this statement into the app. Nothing was saved.")
    return rows, added


# ---------------------------------------------------------------------------
# Debit / savings account statements
# ---------------------------------------------------------------------------

# Money out that isn't spending: paying a credit card (already counted on the card itself).
_CARD_PAYMENT = re.compile(r"^PAGO \d{4,6}\*+\d{4}\b|PAGO[_ ]DE[_ ]TARJETA", re.I)
_OWN_TRANSFER = re.compile(r"^TEF A\s*:\s*(\d{6,})")
# The bank posts a purchase a day or two after the alert email that Gmail sync saw.
_SAME_PURCHASE_DAYS = 2
# A dollar purchase charged to a colones account shows up converted (and with its IVA on a
# separate "IVA -<merchant>" line); Gmail has it in dollars. Colones per dollar that count as
# "the same amount" when the merchant name also matches.
_FX_RANGE = (Decimal(400), Decimal(700))


def _merge_tax_lines(spending):
    """Fold each "IVA ..." line into the purchase with the same reference and date."""
    is_tax = lambda mv: mv.description.upper().startswith("IVA")
    out = [[n, mv] for n, mv in spending if not is_tax(mv)]
    for n, tax in ((n, mv) for n, mv in spending if is_tax(mv)):
        host = next((h for h in out if h[1].reference == tax.reference and h[1].date == tax.date), None)
        if host is None:
            out.append([n, tax])
        else:
            host[1] = dataclasses.replace(host[1], amount=host[1].amount + tax.amount)
    return sorted((tuple(h) for h in out), key=lambda h: h[0])


def _merchant_words(name: str):
    return {w for w in re.findall(r"[a-z]{4,}", (name or "").lower())}


def _same_purchase(t: models.Transaction, mv, currency: str) -> bool:
    if abs((t.date - mv.date).days) > _SAME_PURCHASE_DAYS:
        return False
    if t.currency == currency:
        return Decimal(str(t.amount)) == mv.amount
    if currency == "CRC" and t.currency == "USD" and t.amount:
        rate = mv.amount / Decimal(str(t.amount))
        return _FX_RANGE[0] <= rate <= _FX_RANGE[1] and bool(
            _merchant_words(t.commerce_name) & _merchant_words(mv.description))
    return False


def debit_card(db: Session, acct: sp.DebitAccountStatement, create: bool) -> Optional[models.Card]:
    """The app's card for a bank account: the debit card linked to that account (its
    "account_last4"), else a card whose own last 4 happen to be the account's, otherwise
    (if create) a new debit card for the account. The account's number is not the card's:
    link an existing card to the account in Cards to keep its movements together."""
    card = (db.query(models.Card).filter(models.Card.account_last4 == acct.account_last4).first()
            or db.query(models.Card).filter(models.Card.last_four == acct.account_last4,
                                            models.Card.account_last4.is_(None)).first())
    if card is None and create:
        card = models.Card(
            # No brand printed = an account with no card (savings): name it as the account.
            name=(f"{acct.bank} {acct.brand} - cuenta ••{acct.account_last4}" if acct.brand
                  else f"{acct.bank} cuenta ••{acct.account_last4}"),
            account_last4=acct.account_last4, card_type="debit", bank=acct.bank,
            supports_crc=acct.currency == "CRC", supports_usd=acct.currency == "USD",
        )
        db.add(card)
        db.flush()
    return card


def import_debit_accounts(db: Session, accounts: List[sp.DebitAccountStatement]) -> List[dict]:
    """Save each account's spending as transactions. Per account, returns a summary.

    Imported: purchases, SINPE Móvil sent, ATM withdrawals, transfers to other people.
    Skipped: money in (salary, transfers received), credit card payments (counted on the
    card), transfers between the person's own accounts in the same statement, and lines
    the app already has - the same amount and currency within a couple of days, usually
    from the Gmail sync. An account that doesn't add up imports nothing.
    Idempotent: every line gets a stable key, so re-uploading adds nothing twice."""
    own_accounts = {re.sub(r"\D", "", a.iban) for a in accounts}
    results = []
    for acct in accounts:
        summary = {
            "bank": acct.bank, "account_last4": acct.account_last4, "currency": acct.currency,
            "period": acct.period, "card_name": None, "added": 0, "already_had": 0,
            "skipped_payments": 0, "credits": sum(mv.is_credit for mv in acct.movements),
            "status": acct.status, "warnings": list(acct.warnings),
        }
        results.append(summary)
        if acct.warnings or not acct.movements:
            continue

        spending = []
        for n, mv in enumerate(acct.movements, start=1):
            if mv.is_credit:
                continue
            own = _OWN_TRANSFER.match(mv.description)
            if _CARD_PAYMENT.search(mv.description) or (own and any(own.group(1) in a for a in own_accounts)):
                summary["skipped_payments"] += 1
                continue
            spending.append((n, mv))
        spending = _merge_tax_lines(spending)
        if not spending:
            continue

        prefix = f"statement:debit:{acct.bank}:{acct.account_last4}:{acct.period}:"
        lo = min(mv.date for _, mv in spending) - timedelta(days=_SAME_PURCHASE_DAYS)
        hi = max(mv.date for _, mv in spending) + timedelta(days=_SAME_PURCHASE_DAYS)
        existing = (db.query(models.Transaction)
                    .filter(models.Transaction.date.between(lo, hi),
                            models.Transaction.transaction_type == "purchase")
                    .all())
        already_keys = {t.gmail_message_id for t in existing if (t.gmail_message_id or "").startswith(prefix)}
        deleted_keys = crud.deleted_source_keys(db, prefix)     # deleted by hand: not re-added, asked about
        # Transactions from elsewhere (Gmail, typed by hand); each one can stand in for one line only.
        # Lines of other imported statements (credit cards) are never the same purchase.
        others = [t for t in existing if not (t.gmail_message_id or "").startswith("statement:")]

        card = None
        for n, mv in spending:
            key = f"{prefix}{n}"
            if key in deleted_keys:
                crud.note_resurfaced(db, key)
                summary["already_had"] += 1
                continue
            if key in already_keys:
                summary["already_had"] += 1
                continue
            twin = next((t for t in others if _same_purchase(t, mv, acct.currency)), None)
            if twin is not None:
                others.remove(twin)
                summary["already_had"] += 1
                continue
            card = card or debit_card(db, acct, create=True)
            db.add(models.Transaction(
                date=mv.date, amount=mv.amount, currency=acct.currency, commerce_name=mv.description,
                transaction_type="purchase", card_id=card.id,
                category_id=crud.match_category_rule(db, mv.description) or card.default_category_id,
                gmail_message_id=key, description=f"Imported from {acct.bank} account statement {acct.period}",
            ))
            summary["added"] += 1
        found = card or debit_card(db, acct, create=False)
        summary["card_name"] = found.name if found else None
    return results


def import_any(db: Session, pdf_bytes: bytes):
    """Upload path for any statement PDF: a credit card statement (stored, plus its
    movements for banks that print them) or a debit / savings account statement (its
    spending as transactions). Returns (statement rows, debit account summaries, new
    transactions). All or nothing."""
    text = sp.extract_text(pdf_bytes)
    if not sp.looks_like_debit_account(text):
        rows, added = import_pdf_with_transactions(db, pdf_bytes)
        return rows, [], added
    accounts = sp.parse_debit_pdf(pdf_bytes)
    try:
        results = import_debit_accounts(db, accounts)
        db.commit()
    except Exception:
        db.rollback()
        logger.exception("Saving an imported account statement failed")
        raise sp.StatementError("We couldn't read this statement into the app. Nothing was saved.")
    return [], results, sum(r["added"] for r in results)


def import_pdf(db: Session, pdf_bytes: bytes) -> List[models.Statement]:
    """Upload path: the statement, plus its purchases/payments as transactions."""
    return import_pdf_with_transactions(db, pdf_bytes)[0]


def reparse_all(db: Session) -> List[models.Statement]:
    """Re-run the current parser over every stored statement's text (after a parser fix)."""
    rows = []
    for raw_text in {r.raw_text for r in db.query(models.Statement).all() if r.raw_text}:
        try:
            parsed = sp.parse_text(raw_text)
        except sp.StatementError:
            continue
        rows.extend(store(db, p, raw_text) for p in parsed)
    db.commit()
    return rows


DUE_WARNING_DAYS = 7


def due_soon(db: Session, today: date = None) -> List[dict]:
    """Latest statement per account whose pay-in-full date is within a week
    (or already passed) and which hasn't been marked paid, soonest first."""
    today = today or date.today()
    latest = {}
    for row in db.query(models.Statement).order_by(models.Statement.period).all():
        latest[(row.bank, row.account_last4)] = row   # later periods overwrite earlier ones
    due = []
    for row in latest.values():
        if row.paid_on is not None or row.cash_due_date is None:
            continue
        days_left = (row.cash_due_date - today).days
        if days_left > DUE_WARNING_DAYS:
            continue
        due.append({
            "id": row.id,
            "card_name": row.card.name if row.card else f"••••{row.account_last4}",
            "account_last4": row.account_last4,
            "period": row.period,
            "cash_due_date": row.cash_due_date,
            "days_left": days_left,
            "min_payment_crc": row.min_payment_crc, "min_payment_usd": row.min_payment_usd,
            "cash_payment_crc": row.cash_payment_crc, "cash_payment_usd": row.cash_payment_usd,
        })
    return sorted(due, key=lambda d: d["days_left"])


def set_paid(db: Session, statement_id: int, paid: bool):
    row = db.get(models.Statement, statement_id)
    if row is None:
        return None
    row.paid_on = date.today() if paid else None
    db.commit()
    return row
