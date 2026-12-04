"""Card terms - interest rates, insurance, installment fees - in a TOML file that can
be read and edited by hand. Every card says when its numbers were last verified and
where they came from, so stale rates are easy to spot.

The file sits next to the database: card_terms.toml for the default profile,
profiles/<name>.card_terms.toml for a profile (CARD_TERMS_PATH overrides). It is
gitignored - it describes the user's own cards.

Importing a statement PDF (or re-parsing them) refreshes the card's rates and
insurance from the statement and stamps last_verified. Fields a statement never
carries - installment_fee_pct, installment_months, notes - are only ever changed by
hand. An older statement never overwrites numbers taken from a newer one.

When the file has a value it wins over the statement's own figure everywhere
(cost of debt, payoff plans, the installments simulator), so a rate corrected by
hand sticks until the next newer statement brings its own.

    [[card]]
    name = "VISA Emerald"
    bank = "Promerica"
    account = "1234"            # last 4 of the account, as on the statement
    apr_crc = 36.23             # % per year on colones
    apr_usd = 29.96             # % per year on dollars
    insurance_crc = 0           # insurance / services billed every month
    insurance_usd = 0
    installment_fee_pct = 12    # fee to move purchases to 0% installments (traslado)
    installment_months = 12
    source = "statement 2026-11"
    statement_period = "2026-11"
    last_verified = 2026-12-03
    notes = ""
"""
import logging
import os
import threading
from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Optional

import tomlkit
from sqlalchemy.engine import make_url

from . import database

HEADER = """\
Card terms: interest rates, insurance and installment fees per card.

Updated automatically when a statement PDF is imported (rates, insurance,
last_verified). Edit by hand for what statements don't show - installment_fee_pct,
installment_months, notes - or to correct a rate; set source = "manual" and
last_verified to the day you checked. A newer statement overwrites rates and
insurance again.
"""

logger = logging.getLogger(__name__)

STATEMENT_FIELDS = ("apr_crc", "apr_usd", "insurance_crc", "insurance_usd")
_lock = threading.Lock()


@dataclass
class CardTerms:
    apr_crc: Optional[Decimal] = None
    apr_usd: Optional[Decimal] = None
    insurance_crc: Optional[Decimal] = None
    insurance_usd: Optional[Decimal] = None
    installment_fee_pct: Optional[Decimal] = None
    installment_months: Optional[int] = None
    last_verified: Optional[date] = None
    source: Optional[str] = None
    notes: Optional[str] = None


def path() -> Path:
    override = os.getenv("CARD_TERMS_PATH")
    if override:
        return Path(override)
    db_file = make_url(database.DATABASE_URL).database
    if db_file:
        db_path = Path(db_file)
        name = "card_terms.toml" if db_path.name == "budgeting.db" else f"{db_path.stem}.card_terms.toml"
        return db_path.with_name(name)
    return database.BASE_DIR / "card_terms.toml"


class TermsFileError(Exception):
    """card_terms.toml exists but isn't valid TOML (e.g. a typo from a hand edit)."""


def _load() -> tomlkit.TOMLDocument:
    p = path()
    if p.exists():
        try:
            return tomlkit.parse(p.read_text(encoding="utf-8"))
        except Exception as e:
            raise TermsFileError(str(e)) from e
    doc = tomlkit.document()
    for line in HEADER.splitlines():
        doc.add(tomlkit.comment(line) if line else tomlkit.nl())
    doc.add(tomlkit.nl())
    return doc


def _save(doc: tomlkit.TOMLDocument) -> None:
    p = path()
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".toml.tmp")
    tmp.write_text(tomlkit.dumps(doc), encoding="utf-8")
    tmp.replace(p)


def _find(doc, bank: str, account: str, name: Optional[str]):
    for entry in doc.get("card", []):
        if entry.get("bank") == bank and str(entry.get("account", "")) == account:
            return entry
    if name:  # a card added by hand without its account yet
        for entry in doc.get("card", []):
            if entry.get("name") == name and not entry.get("account"):
                return entry
    return None


def _dec(value) -> Optional[Decimal]:
    return None if value is None or value == "" else Decimal(str(value))


def terms_for(bank: str, account: str, name: Optional[str] = None) -> CardTerms:
    """The card's terms from the file (all None when it has no entry, or when the
    file can't be read - callers then fall back to the statement's own figures)."""
    try:
        entry = _find(_load(), bank, account, name)
    except TermsFileError as e:
        logger.warning("Ignoring %s: %s", path(), e)
        return CardTerms()
    if entry is None:
        return CardTerms()
    verified = entry.get("last_verified")
    months = entry.get("installment_months")
    return CardTerms(
        apr_crc=_dec(entry.get("apr_crc")), apr_usd=_dec(entry.get("apr_usd")),
        insurance_crc=_dec(entry.get("insurance_crc")), insurance_usd=_dec(entry.get("insurance_usd")),
        installment_fee_pct=_dec(entry.get("installment_fee_pct")),
        installment_months=int(months) if months else None,
        last_verified=verified if isinstance(verified, date) else None,
        source=entry.get("source"), notes=entry.get("notes") or None,
    )


def terms_for_statement(st) -> CardTerms:
    """Terms for a stored statement's card, with the statement's own figures filling
    any gap the file leaves."""
    t = terms_for(st.bank, st.account_last4, st.card.name if st.card else None)
    for field in STATEMENT_FIELDS:
        if getattr(t, field) is None:
            setattr(t, field, getattr(st, field))
    return t


def record_statement(st, card_name: Optional[str], today: Optional[date] = None) -> Optional[str]:
    """Refresh the card's entry from a stored statement and stamp last_verified.
    Skipped when the file already holds numbers from a newer statement. Returns a
    warning to show with the statement if the file couldn't be updated - a broken
    hand-edited file is left untouched, never overwritten."""
    today = today or date.today()
    with _lock:
        try:
            doc = _load()
        except TermsFileError as e:
            logger.warning("Not updating %s: %s", path(), e)
            return ("card_terms.toml has a syntax error, so this statement's rates weren't saved there - "
                    "fix the file and upload again.")
        entry = _find(doc, st.bank, st.account_last4, card_name)
        if entry is None:
            entry = tomlkit.table()
            entry["name"] = card_name or f"{st.bank} {st.account_last4}"
            entry["bank"] = st.bank
            entry["account"] = st.account_last4
            if "card" not in doc:
                doc["card"] = tomlkit.aot()
            doc["card"].append(entry)
            new_entry = True
        else:
            new_entry = False
        if not new_entry and str(entry.get("statement_period", "")) > (st.period or ""):
            return  # an older statement: keep what the newer one said
        entry["account"] = st.account_last4
        if card_name:
            entry["name"] = card_name
        for field in STATEMENT_FIELDS:
            value = getattr(st, field)
            if value is not None:
                entry[field] = float(value)
        for field, default in (("installment_fee_pct", None), ("installment_months", None), ("notes", "")):
            if field not in entry and default is not None:
                entry[field] = default
        entry["source"] = f"statement {st.period}"
        entry["statement_period"] = st.period
        entry["last_verified"] = today
        if new_entry:
            entry.add(tomlkit.nl())   # a blank line between cards
        try:
            _save(doc)
        except OSError as e:
            logger.warning("Couldn't write %s: %s", path(), e)
            return "Couldn't save card_terms.toml."
        return None
