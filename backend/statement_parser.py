"""Parse a bank credit-card statement (estado de cuenta) PDF into structured data.

Built to survive layout changes and to fail loudly instead of silently:

* Fields are found by their printed *label* ("Saldo al corte", "Total pago
  mínimo", ...), never by position, so reordered or moved sections still parse.
* Every statement is cross-checked against its own arithmetic (purchase lines
  add up to the printed total, cash payment + period interest = closing
  balance). A mismatch or a missing field becomes a warning and the statement
  is marked "needs_review" - wrong numbers are never stored as if they were
  fine.
* The extracted text is stored with the result, so after a parser fix every
  statement can be re-parsed without uploading the PDFs again.

Currently knows the BAC Credomatic, DAVIbank, Promerica and Banco de Costa Rica (BCR) layouts. Add another bank by
writing a `parse_<bank>(text)` function and registering it in `PARSERS`.
"""
import io
import itertools
import re
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal
from typing import Callable, Dict, List, Optional, Tuple

import logging

logger = logging.getLogger(__name__)

PARSER_VERSION = 3

MONTHS = {
    "ENE": 1, "FEB": 2, "MAR": 3, "ABR": 4, "MAY": 5, "JUN": 6,
    "JUL": 7, "AGO": 8, "SET": 9, "SEP": 9, "OCT": 10, "NOV": 11, "DIC": 12,
}

AMT = r"(\d[\d,]*\.\d{2}-?)"          # 1,234.56  or  1,234.56-  (trailing minus = negative)
DATE = r"(\d{1,2}-[A-Z]{3}-\d{2})"     # 18-SET-26
TOLERANCE = Decimal("0.05")
_BAC_PURCHASE_LINE = re.compile(r"^\d{9,}\s+" + DATE + r"\s+(.*?)\s+(CRC|USD)\s+" + AMT + r"\s*$")


class StatementError(ValueError):
    """The file isn't a statement we can read at all (message is safe to show)."""


@dataclass
class FinancingLine:
    """A bank installment line ("otra línea de financiamiento"), e.g. Tasa Cero."""
    merchant: str = ""
    currency: str = ""
    total_amount: Optional[Decimal] = None
    term_months: Optional[int] = None
    annual_rate: Optional[Decimal] = None
    start_date: Optional[date] = None
    end_date: Optional[date] = None
    installment_amount: Optional[Decimal] = None
    installment_number: Optional[int] = None
    installments_total: Optional[int] = None


@dataclass
class Movement:
    """One purchase or payment line, for banks whose statements we import as transactions."""
    date: date
    merchant: str
    currency: str
    amount: Decimal            # always positive; a refund is a negative purchase
    kind: str = "purchase"     # "purchase" | "payment"
    card_last4: str = ""


@dataclass
class ParsedStatement:
    bank: str = ""
    brand: str = ""
    loyalty_plan: str = ""
    account_last4: str = ""
    card_last4s: List[str] = field(default_factory=list)   # card numbers seen in the movements
    period: str = ""                                       # "2026-09"
    cut_date: Optional[date] = None
    min_due_date: Optional[date] = None
    cash_due_date: Optional[date] = None
    limit_currency: str = ""
    credit_limit: Optional[Decimal] = None
    available: Optional[Decimal] = None
    points_assigned: Optional[Decimal] = None
    # Per currency: {"CRC": {...}, "USD": {...}} with keys previous_balance,
    # purchases_total, payments_total, interest_charged, voluntary_total,
    # other_charges_total, min_payment, cash_payment, closing_balance, apr
    amounts: Dict[str, Dict[str, Optional[Decimal]]] = field(
        default_factory=lambda: {"CRC": {}, "USD": {}})
    financing_lines: List[FinancingLine] = field(default_factory=list)
    # (currency, amount) of every purchase line on the statement (credits are negative) -
    # used to tell which transactions dated on the cut day the statement already includes.
    purchase_lines: List[Tuple[str, Decimal]] = field(default_factory=list)
    movements: List[Movement] = field(default_factory=list)   # filled by parsers that read the movements
    warnings: List[str] = field(default_factory=list)

    @property
    def status(self) -> str:
        return "needs_review" if self.warnings else "ok"


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

def _num(text: str) -> Decimal:
    negative = text.endswith("-")
    value = Decimal(text.rstrip("-").replace(",", ""))
    return -value if negative else value


def _date(text: str) -> Optional[date]:
    m = re.fullmatch(r"(\d{1,2})-([A-Z]{3})-(\d{2})", text.strip())
    if not m or m.group(2) not in MONTHS:
        return None
    return date(2000 + int(m.group(3)), MONTHS[m.group(2)], int(m.group(1)))


def _pair(section: str, label: str) -> Optional[Tuple[Decimal, Decimal]]:
    """`label  <colones>  <dollars>` anywhere on a line."""
    m = re.search(label + r"\s+" + AMT + r"\s+" + AMT, section)
    return (_num(m.group(1)), _num(m.group(2))) if m else None


def extract_text(pdf_bytes: bytes, layout: bool = False) -> str:
    """Text of every page of the PDF. Raises StatementError if unreadable.
    layout=True keeps each line's horizontal spacing, so a column (debits vs credits)
    can be told apart by where its amount ends."""
    from pypdf import PdfReader
    try:
        reader = PdfReader(io.BytesIO(pdf_bytes))
        if reader.is_encrypted and not reader.decrypt(""):
            raise StatementError("That PDF is password-protected - remove the password first.")
        mode = {"extraction_mode": "layout"} if layout else {}
        text = "\n".join(page.extract_text(**mode) or "" for page in reader.pages)
    except StatementError:
        raise
    except Exception:
        raise StatementError("That file isn't a readable PDF.")
    if len(text.strip()) < 200:
        raise StatementError("That PDF has no selectable text (a scan?) - download the original from the bank.")
    return text


# ---------------------------------------------------------------------------
# BAC Credomatic (Costa Rica)
# ---------------------------------------------------------------------------

ACCOUNT_MARK = re.compile(r"Número de cuenta:\s*\*+(\d{4})")


def parse_bac(text: str) -> List[ParsedStatement]:
    """One ParsedStatement per card account in the PDF (a PDF can hold several)."""
    marks = list(ACCOUNT_MARK.finditer(text))
    if not marks:
        return []
    # A section starts at the "Banco:" header just above its account number
    # (brand, dates and limit are printed around it).
    starts = []
    for mark in marks:
        header = text.rfind("Banco:", 0, mark.start())
        starts.append(header if header != -1 else mark.start())
    results = []
    for i, mark in enumerate(marks):
        end = starts[i + 1] if i + 1 < len(marks) else len(text)
        results.append(_parse_bac_section(text[starts[i]:end], mark.group(1)))
    return results


def _parse_bac_section(sec: str, account_last4: str) -> ParsedStatement:
    st = ParsedStatement(bank="BAC", account_last4=account_last4)
    warn = st.warnings.append

    def line_value(label: str) -> str:
        m = re.search(label + r"\s*:?\s*(.+)", sec)
        return m.group(1).strip() if m else ""

    st.brand = line_value(r"Marca de tarjeta")
    st.loyalty_plan = line_value(r"Plan de lealtad")

    # --- dates -------------------------------------------------------------
    st.cut_date = _date(line_value(r"Fecha de corte"))
    st.min_due_date = _date(line_value(r"Fecha límite pago mínimo"))
    st.cash_due_date = _date(line_value(r"Fecha límite pago de contado"))
    m = re.search(r"Mes y año del estado de cuenta:\s*([A-Z]{3})-(\d{4})", sec)
    if m and m.group(1) in MONTHS:
        st.period = f"{m.group(2)}-{MONTHS[m.group(1)]:02d}"
    elif st.cut_date:
        st.period = st.cut_date.strftime("%Y-%m")
    for name, value in (("cut date", st.cut_date), ("payment due date", st.cash_due_date),
                        ("statement month", st.period)):
        if not value:
            warn(f"Couldn't find the {name}.")

    # --- limit / available -------------------------------------------------
    m = re.search(r"Límite de crédito:\s*(USD|CRC)\s*" + AMT, sec)
    if m:
        st.limit_currency, st.credit_limit = m.group(1), _num(m.group(2))
    m = re.search(r"Saldo disponible:\s*(?:USD|CRC)\s*" + AMT, sec)
    if m:
        st.available = _num(m.group(1))

    # --- per-currency totals ------------------------------------------------
    def put(key: str, pair: Optional[Tuple[Decimal, Decimal]]):
        if pair:
            st.amounts["CRC"][key], st.amounts["USD"][key] = pair

    put("previous_balance", _pair(sec, r"Saldo anterior"))
    put("min_payment", _pair(sec, r"Total pago mínimo"))
    put("cash_payment", _pair(sec, r"Total pago de contado"))
    put("closing_balance", _pair(sec, r"(?m)^Saldo al corte"))
    put("voluntary_total", _pair(sec, r"Total por concepto de productos y servicios de elección voluntaria"))
    put("other_charges_total", _pair(sec, r"Total por concepto otros cargos"))
    period_interest = _pair(sec, r"Pago interés del periodo")

    m = re.search(r"Total de compras del periodo[^\n]*?" + AMT + r"\s+" + AMT + r"\s*\n", sec)
    if m:
        st.amounts["CRC"]["purchases_total"], st.amounts["USD"]["purchases_total"] = _num(m.group(1)), _num(m.group(2))

    # "Total de pagos recibidos" prints colones, colones-interest, dollars, dollars-interest.
    m = re.search(r"Total de pagos recibidos\s+" + AMT + r"\s+" + AMT + r"\s+" + AMT + r"\s+" + AMT, sec)
    if m:
        st.amounts["CRC"]["payments_total"], st.amounts["USD"]["payments_total"] = _num(m.group(1)), _num(m.group(3))

    # Interest charged this cycle: every positive "Monto por intereses ..." line
    # (reversals are credits for an earlier cycle and don't count).
    interest = [Decimal(0), Decimal(0)]
    for m in re.finditer(r"(?m)^Monto por intereses[^\d\n]*?\s+" + AMT + r"\s+" + AMT + r"\s*$", sec):
        interest[0] += _num(m.group(1))
        interest[1] += _num(m.group(2))
    st.amounts["CRC"]["interest_charged"], st.amounts["USD"]["interest_charged"] = interest

    m = re.search(r"Tasa Nominal Anual\s+([\d.]+)%\s+([\d.]+)%", sec)
    if m:
        st.amounts["CRC"]["apr"], st.amounts["USD"]["apr"] = Decimal(m.group(1)), Decimal(m.group(2))
    m = re.search(r"Asignados:\s*([\d,]+(?:\.\d+)?)", sec)
    if m:
        st.points_assigned = Decimal(m.group(1).replace(",", ""))

    for key, label in (("closing_balance", "closing balance"), ("min_payment", "minimum payment"),
                       ("cash_payment", "pay-in-full amount")):
        if "CRC" not in st.amounts or key not in st.amounts["CRC"]:
            warn(f"Couldn't find the {label}.")

    # --- purchase lines: the cross-check, and the purchases themselves -----
    # "<reference> 18-AGO-26 <merchant> CRC 1,000.00" under a "************1112 NAME" header
    # per card. Only purchases: a payment line prints one or two amounts in colones/dollars
    # columns that plain text can't tell apart, so payments come from the printed totals.
    start = sec.find("B) Detalle de compras")
    stop = sec.find("Total de compras del periodo")
    if start != -1 and stop != -1:
        region = sec[start:stop]
        st.card_last4s = sorted(set(re.findall(r"\*{8,}(\d{4})", region)))
        sums = {"CRC": Decimal(0), "USD": Decimal(0)}
        card = ""
        for line in region.splitlines():
            header = re.match(r"\s*\*{8,}(\d{4})", line)
            if header:
                card = header.group(1)
                continue
            m = _BAC_PURCHASE_LINE.match(line)
            if not m:
                continue
            cur, amount = m.group(3), _num(m.group(4))
            sums[cur] += amount
            st.purchase_lines.append((cur, amount))
            when = _date(m.group(1))
            if when:
                st.movements.append(Movement(when, m.group(2).strip(), cur, amount, "purchase", card))
            else:
                warn(f"Couldn't read the date of a purchase line ({m.group(1)}).")
        for cur in ("CRC", "USD"):
            printed = st.amounts[cur].get("purchases_total")
            if printed is not None and abs(sums[cur] - printed) > TOLERANCE:
                warn(f"{cur} purchase lines add up to {sums[cur]:,.2f} but the statement total is "
                     f"{printed:,.2f} - a line may be missing or unreadable.")
    else:
        warn("Couldn't find the purchases section.")

    # --- arithmetic cross-check ---------------------------------------------
    if period_interest:
        for i, cur in enumerate(("CRC", "USD")):
            cash = st.amounts[cur].get("cash_payment")
            closing = st.amounts[cur].get("closing_balance")
            if cash is not None and closing is not None and abs(cash + period_interest[i] - closing) > TOLERANCE:
                warn(f"{cur}: pay-in-full amount + period interest doesn't equal the closing balance - "
                     "the layout may have changed.")

    st.financing_lines = _parse_financing_lines(sec)
    return st


def _parse_financing_lines(sec: str) -> List[FinancingLine]:
    blocks = re.split(r"Otras líneas de financiamiento \(Línea # \d+\)", sec)[1:]
    lines = []
    for block in blocks:
        fl = FinancingLine()

        def grab(pattern, conv=lambda s: s):
            m = re.search(pattern, block)
            return conv(m.group(1)) if m else None

        fl.total_amount = grab(r"Monto de crédito\s+" + AMT, _num)
        fl.term_months = grab(r"Plazo del crédito en meses\s+(\d+)", int)
        fl.currency = grab(r"Moneda\s+(USD|CRC)") or ""
        fl.annual_rate = grab(r"Tasa nominal anual\s+([\d.]+)", Decimal)
        fl.merchant = (grab(r"Origen del crédito \(establecimiento\)\s+(.*?)\s+Tasa de interés total") or "").strip()
        fl.start_date = grab(r"Fecha del inicio del crédito\s+" + DATE, _date)
        fl.end_date = grab(r"Fecha finalización del crédito\s+" + DATE, _date)
        fl.installment_amount = grab(r"Monto de la cuota otra línea de financiamiento\s+" + AMT, _num)
        m = re.search(r"Cuota No\.\s*(\d+) de (\d+)", block)
        if m:
            fl.installment_number, fl.installments_total = int(m.group(1)), int(m.group(2))
        if fl.total_amount is not None or fl.installment_amount is not None:
            lines.append(fl)
    return lines


# ---------------------------------------------------------------------------
# DAVIbank (Costa Rica, formerly Scotiabank)
# ---------------------------------------------------------------------------

DAVI_AMT = r"(-?\d[\d,]*\.\d{2})"
DAVI_DATE = r"(\d{2}/\d{2}/\d{4})"


def _davi_date(text: str) -> Optional[date]:
    m = re.fullmatch(DAVI_DATE, text.strip())
    if not m:
        return None
    d, mo, y = (int(x) for x in m.group(1).split("/"))
    try:
        return date(y, mo, d)
    except ValueError:
        return None


def _davi_pair(sec: str, label: str) -> Optional[Tuple[Decimal, Decimal]]:
    m = re.search(label + r"\s+" + DAVI_AMT + r"\s+" + DAVI_AMT, sec)
    return (Decimal(m.group(1).replace(",", "")), Decimal(m.group(2).replace(",", ""))) if m else None


def _assign_payment_currencies(st: ParsedStatement, warn) -> None:
    """A payment line doesn't say whether it paid colones or dollars. All are taken as
    colones, unless the printed per-currency totals say otherwise: then the lines
    that add up to the dollar total are the dollar payments."""
    pays = [mv for mv in st.movements if mv.kind == "payment"]
    crc_total = st.amounts["CRC"].get("payments_total")
    usd_total = st.amounts["USD"].get("payments_total")
    if not pays or crc_total is None or usd_total is None:
        return
    if usd_total:
        for r in range(1, len(pays) + 1):
            for combo in itertools.combinations(pays, r):
                if abs(sum(m.amount for m in combo) - usd_total) <= TOLERANCE:
                    for m in combo:
                        m.currency = "USD"
                    break
            else:
                continue
            break
    for cur, printed in (("CRC", crc_total), ("USD", usd_total)):
        got = sum((m.amount for m in pays if m.currency == cur), Decimal(0))
        if abs(got - printed) > TOLERANCE:
            warn(f"{cur} payment lines add up to {got:,.2f} but the statement shows {printed:,.2f}.")


def parse_davibank(text: str) -> List[ParsedStatement]:
    """DAVIbank prints one account per PDF. Colones and dollars are two columns,
    but the text extraction drops the column, so a purchase's currency is inferred
    (Costa Rican merchant = colones, foreign = dollars) and then verified against
    the printed per-currency totals - a mismatch makes the statement needs_review."""
    m = re.search(r"Número de Cuenta\s*\*+(\d{4})", text)
    if not m:
        return []
    st = ParsedStatement(bank="DAVIbank", account_last4=m.group(1), brand="VISA")
    warn = st.warnings.append
    dec = lambda t: Decimal(t.replace(",", ""))

    def after(label):
        mm = re.search(label + r"\s*:?\s*(.+)", text)
        return mm.group(1).strip() if mm else ""

    st.cut_date = _davi_date(after(r"Fecha de corte"))
    st.cash_due_date = _davi_date(after(r"Fecha límite para el pago de contado"))
    st.min_due_date = _davi_date(after(r"Fecha límite del pago mínimo"))
    mm = re.search(r"Mes y año del estado de cuenta:\s*(\d{2})/(\d{4})", text)
    if mm:
        st.period = f"{mm.group(2)}-{mm.group(1)}"
    elif st.cut_date:
        st.period = st.cut_date.strftime("%Y-%m")
    for name, value in (("cut date", st.cut_date), ("payment due date", st.cash_due_date),
                        ("statement month", st.period)):
        if not value:
            warn(f"Couldn't find the {name}.")

    # The statement prints the limit and available balance without a currency;
    # the card is a dollar-limit card (colones and dollars both draw on it).
    mm = re.search(r"Límite de crédito\s+" + DAVI_AMT, text)
    if mm:
        st.limit_currency, st.credit_limit = "USD", dec(mm.group(1))
    mm = re.search(r"Saldo disponible\s+" + DAVI_AMT, text)
    if mm:
        st.available = dec(mm.group(1))

    def put(key, pair):
        if pair:
            st.amounts["CRC"][key], st.amounts["USD"][key] = pair

    put("previous_balance", _davi_pair(text, r"(?m)^Saldo anterior"))
    put("min_payment", _davi_pair(text, r"(?m)^Total pago mínimo"))
    put("cash_payment", _davi_pair(text, r"Total pago de contado"))
    put("purchases_total", _davi_pair(text, r"Total compras del período \([^)]*\)"))
    put("voluntary_total", _davi_pair(text, r"Total por concepto Productos y Servicios de Elección Voluntaria"))
    put("other_charges_total", _davi_pair(text, r"Total por concepto otros cargos"))
    put("interest_charged", _davi_pair(text, r"Total por conceptos de intereses"))
    pays = _davi_pair(text, r"(?m)^Pagos recibidos")
    if pays:
        st.amounts["CRC"]["payments_total"], st.amounts["USD"]["payments_total"] = abs(pays[0]), abs(pays[1])
    # Pay-in-full already includes this cycle's interest, so it is the closing balance.
    for cur in ("CRC", "USD"):
        st.amounts[cur]["closing_balance"] = st.amounts[cur].get("cash_payment")
    mm = re.search(r"TASA NOMINAL ANUAL[\s\S]*?MONEDA LOCAL\s+([\d.]+)%[\s\S]*?MONEDA DOLARES\s+([\d.]+)%", text)
    if mm:
        st.amounts["CRC"]["apr"], st.amounts["USD"]["apr"] = dec(mm.group(1)), dec(mm.group(2))

    for key, label in (("closing_balance", "closing balance"), ("min_payment", "minimum payment"),
                       ("cash_payment", "pay-in-full amount")):
        if key not in st.amounts["CRC"]:
            warn(f"Couldn't find the {label}.")

    # --- payments -----------------------------------------------------------
    pay_start = text.find("Detalle de pagos del período")
    buy_start = text.find("Detalle de compras del período")
    buy_end = text.find("Total compras del período")
    if pay_start != -1 and buy_start != -1:
        for line in text[pay_start:buy_start].splitlines():
            mm = re.match(DAVI_DATE + r"\s+(.+?)\s+\((-?[\d,]+\.\d{2})\)", line.strip())
            if mm and _davi_date(mm.group(1)):
                st.movements.append(Movement(_davi_date(mm.group(1)), mm.group(2).strip(), "CRC",
                                             abs(dec(mm.group(3))), "payment"))
        _assign_payment_currencies(st, warn)

    # --- purchases ------------------------------------------------------------
    if buy_start != -1 and buy_end != -1:
        card = ""
        sums = {"CRC": Decimal(0), "USD": Decimal(0)}
        for line in text[buy_start:buy_end].splitlines():
            line = line.strip()
            mc = re.match(r"Tarjeta:\s*\*+(\d{4})", line)
            if mc:
                card = mc.group(1)
                continue
            mm = re.match(DAVI_DATE + r"\s+(.+?)\s+(\()?(-?[\d,]+\.\d{2})\)?$", line)
            if not mm or not _davi_date(mm.group(1)):
                continue
            amount = dec(mm.group(4))
            if mm.group(3):          # (65.00) = a credit/refund
                amount = -abs(amount)
            desc = mm.group(2).strip()
            # "MERCHANT   PLACE / CC": the country code decides the currency.
            country = re.search(r"/\s*([A-Z]{2})$", desc)
            cur = "CRC" if country and country.group(1) == "CR" else "USD"
            words = re.sub(r"\s*/\s*[A-Z]{2}$", "", desc).split()
            # The place is the last word - or the last two for "SAN JOSE", "SANTA ANA", "LA UNION"...
            place = 2 if len(words) > 2 and words[-2] in ("SAN", "SANTA", "LA", "EL", "CIUDAD") else 1
            merchant = " ".join(words[:-place]) or " ".join(words)
            st.movements.append(Movement(_davi_date(mm.group(1)), merchant, cur, amount, "purchase", card))
            st.purchase_lines.append((cur, amount))
            sums[cur] += amount
            if card and card not in st.card_last4s:
                st.card_last4s.append(card)
        for cur in ("CRC", "USD"):
            printed = st.amounts[cur].get("purchases_total")
            if printed is not None and abs(sums[cur] - printed) > TOLERANCE:
                warn(f"{cur} purchase lines add up to {sums[cur]:,.2f} but the statement total is "
                     f"{printed:,.2f} - a line may be missing or in the wrong currency.")
    else:
        warn("Couldn't find the purchases section.")

    # --- arithmetic cross-check ---------------------------------------------
    for cur in ("CRC", "USD"):
        a = st.amounts[cur]
        needed = ("previous_balance", "purchases_total", "interest_charged", "cash_payment")
        if all(a.get(k) is not None for k in needed):
            expected = (a["previous_balance"] - a.get("payments_total", Decimal(0)) + a["purchases_total"]
                        + a["interest_charged"] + a.get("voluntary_total", Decimal(0))
                        + a.get("other_charges_total", Decimal(0)))
            if abs(expected - a["cash_payment"]) > TOLERANCE:
                warn(f"{cur}: previous balance - payments + purchases + interest + charges is "
                     f"{expected:,.2f}, not the printed pay-in-full {a['cash_payment']:,.2f}.")
    return [st]


# ---------------------------------------------------------------------------
# Promerica (Costa Rica) - VISA / Mastercard card statement
# ---------------------------------------------------------------------------

PROMERICA_AMT = r"([\d,]+\.\d{2})"
PROMERICA_DATE = r"(\d{2}/\d{2}/\d{4})"


def _promerica_pair(text: str, pattern: str) -> Optional[Tuple[Decimal, Decimal]]:
    mm = re.search(pattern, text)
    if not mm:
        return None
    return Decimal(mm.group(1).replace(",", "")), Decimal(mm.group(2).replace(",", ""))


def parse_promerica(text: str) -> List[ParsedStatement]:
    """Promerica prints one card per statement, and the text extraction loses the
    column layout, so only fields with a single, label-adjacent value are read:
    the cut date, the two due dates, minimum and pay-in-full amounts (CRC + USD
    pairs), purchases total and closing balance. Interest and insurance are not
    read from the scrambled breakdown - they stay empty and the statement is
    flagged, rather than guessing their values."""
    m = re.search(r"XXXX-XXXX-XXXX-(\d{4})", text)
    if not m:
        return []
    card_last4 = m.group(1)
    account = re.search(r"XXXXX(\d{4})\s*Número de Cuenta", text)
    st = ParsedStatement(bank="Promerica", brand="VISA", account_last4=account.group(1) if account else card_last4,
                         card_last4s=[card_last4])
    warn = st.warnings.append

    mm = re.search(PROMERICA_DATE + r"\s*Fecha de [Cc]orte", text)
    if mm:
        st.cut_date = datetime.strptime(mm.group(1), "%d/%m/%Y").date()
    mm = re.search(PROMERICA_DATE + r"\s*Fecha l[ií]mite pago m[ií]nimo", text)
    if mm:
        st.min_due_date = datetime.strptime(mm.group(1), "%d/%m/%Y").date()
    mm = re.search(PROMERICA_DATE + r"\s*Total pago de contado", text)
    if mm:
        st.cash_due_date = datetime.strptime(mm.group(1), "%d/%m/%Y").date()
    st.period = st.cut_date.strftime("%Y-%m") if st.cut_date else ""
    for name, value in (("cut date", st.cut_date), ("pay-in-full due date", st.cash_due_date),
                        ("minimum payment due date", st.min_due_date)):
        if not value:
            warn(f"Couldn't find the {name}.")

    def put(key, pair):
        if pair:
            st.amounts["CRC"][key], st.amounts["USD"][key] = pair

    put("min_payment", _promerica_pair(
        text, r"Total pago minimo\s+Total pago contado\s+" + PROMERICA_AMT + r"\s+" + PROMERICA_AMT))
    if "min_payment" in st.amounts["CRC"]:
        # The same line carries the pay-in-full pair right after the minimum pair.
        mm = re.search(r"Total pago minimo\s+Total pago contado\s+" + PROMERICA_AMT + r"\s+" + PROMERICA_AMT
                       + r"\s+" + PROMERICA_AMT + r"\s+" + PROMERICA_AMT, text)
        if mm:
            st.amounts["CRC"]["cash_payment"] = Decimal(mm.group(3).replace(",", ""))
            st.amounts["USD"]["cash_payment"] = Decimal(mm.group(4).replace(",", ""))
    put("purchases_total", _promerica_pair(
        text, r"Total de compras del periodo[^\n]*?" + PROMERICA_AMT + r"\s+" + PROMERICA_AMT))
    put("closing_balance", _promerica_pair(
        text, r"SALDO AL CORTE POR RUBRO\s+" + PROMERICA_AMT + r"\s+" + PROMERICA_AMT))

    # Annual rates: the box headed "TASA INTERES TOTAL ANUALIZADA / TASA ANUAL MAXIMA (TAM)"
    # lists the total annualized rate (colones, dollars) and then the TAM pair.
    mm = re.search(r"TOTAL\s*ANUALIZADA\s*TASA\s*ANUAL\s*MAXIMA\s*\(TAM\)\s*([\d.]+)%\s*([\d.]+)%", text)
    if mm:
        st.amounts["CRC"]["apr"], st.amounts["USD"]["apr"] = Decimal(mm.group(1)), Decimal(mm.group(2))
    else:
        warn("Couldn't find the interest rate.")

    for key, label in (("closing_balance", "closing balance"), ("min_payment", "minimum payment"),
                       ("cash_payment", "pay-in-full amount")):
        if key not in st.amounts["CRC"]:
            warn(f"Couldn't find the {label}.")
    warn("Interest and insurance aren't read from this layout - check them on the PDF.")
    return [st]


# ---------------------------------------------------------------------------
# Banco de Costa Rica (BCR) - colones VISA card statement
# ---------------------------------------------------------------------------

# Strict thousands grouping: the text extraction glues an amount to the reference
# number after it ("123,456.7800537885"), so the grouping is what tells them apart.
BCR_AMT = r"(-?\d{1,3}(?:,\d{3})*\.\d{2})"
BCR_DATE = r"(\d{2}/\d{2}/\d{2})"


def _bcr_date(text: str) -> Optional[date]:
    try:
        return datetime.strptime(text.strip(), "%d/%m/%y").date()
    except ValueError:
        return None


def parse_bcr(text: str) -> List[ParsedStatement]:
    """BCR prints one card per statement, in colones only ("Moneda Local"; a
    foreign purchase is already converted). The header values are extracted
    out of order from their labels, so dates and amounts are taken from the
    sections where they sit next to their label, and the limit / available
    pair is cross-checked against the closing balance."""
    m = re.search(r"Nro\. Tarjeta\s*\*{4}-\*{4}-\*{4}-(\d{4})", text)
    if not m:
        return []
    card_last4 = m.group(1)
    iban = re.search(r"\bCR\d{18,20}\b", text)
    st = ParsedStatement(bank="BCR", brand="VISA", limit_currency="CRC", card_last4s=[card_last4],
                         account_last4=iban.group(0)[-4:] if iban else card_last4)
    warn = st.warnings.append
    dec = lambda t: Decimal(t.replace(",", ""))
    crc = st.amounts["CRC"]

    def amount(label):
        mm = re.search(label + r"\s*" + BCR_AMT, text)
        return dec(mm.group(1)) if mm else None

    # --- dates ----------------------------------------------------------------
    mm = re.search(r"Periodo Comprendido Del\s*" + BCR_DATE + r"\s*Al\s*" + BCR_DATE, text)
    if mm:
        st.cut_date = _bcr_date(mm.group(2))
    mm = re.search(r"Total Pago de Contado\s*" + BCR_DATE + r"\s+" + BCR_DATE, text)
    if mm:
        st.cash_due_date, st.min_due_date = _bcr_date(mm.group(1)), _bcr_date(mm.group(2))
    st.period = st.cut_date.strftime("%Y-%m") if st.cut_date else ""
    for name, value in (("cut date", st.cut_date), ("pay-in-full due date", st.cash_due_date),
                        ("minimum payment due date", st.min_due_date)):
        if not value:
            warn(f"Couldn't find the {name}.")

    # --- totals ---------------------------------------------------------------
    crc["previous_balance"] = amount(r"Total Saldo\s+Anterior")
    crc["payments_total"] = amount(r"Total pagos recibidos")
    crc["purchases_total"] = amount(r"Total de compras del periodo Del\s*\S+\s*Al\s*\S+")
    crc["interest_charged"] = amount(r"Total por concepto de Intereses")
    crc["voluntary_total"] = amount(r"Total por concepto Productos y Servicios de Elección Voluntaria")
    other = amount(r"Total por Concepto otros cargos")
    collection = amount(r"Total cargos por gestión evidenciable de cobro")
    if other is not None:
        crc["other_charges_total"] = other + (collection or Decimal(0))
    # "Total Pago de Contado" / "Total Pago Mínimo" labels come first, then min, then pay-in-full.
    mm = re.search(r"Total Pago de ContadoTotal Pago Mínimo\s*" + BCR_AMT + r"\s+" + BCR_AMT, text)
    if mm:
        crc["min_payment"], crc["cash_payment"] = dec(mm.group(1)), dec(mm.group(2))
    # Summary box: the first value row after its labels is "Saldo Total" (capital, interest, total).
    mm = re.search(r"Avances Del Periodo\s+" + BCR_AMT + r"\s+" + BCR_AMT + r"\s+" + BCR_AMT, text)
    if mm:
        crc["closing_balance"] = dec(mm.group(3))
    crc = {k: v for k, v in crc.items() if v is not None}
    st.amounts["CRC"] = crc
    for key, label in (("closing_balance", "closing balance"), ("min_payment", "minimum payment"),
                       ("cash_payment", "pay-in-full amount"), ("previous_balance", "previous balance"),
                       ("purchases_total", "purchases total"), ("interest_charged", "interest charged")):
        if key not in crc:
            warn(f"Couldn't find the {label}.")
    if "min_payment" in crc and "cash_payment" in crc and crc["min_payment"] > crc["cash_payment"]:
        warn("The minimum payment is larger than the pay-in-full amount - they may be swapped.")

    # Nominal annual rate: the first figure of the rates box.
    mm = re.search(r"TASA NOMINAL\s*ANUAL[\s\S]*?Moneda Local[\s\S]*?\n(\d{1,2}\.\d{2})\s", text)
    if mm:
        crc["apr"] = dec(mm.group(1))
    else:
        warn("Couldn't find the interest rate.")

    mm = re.search(r"INFORMACION DE PLANES DE LEALTAD\s*\n(.+?)\s+" + BCR_AMT, text)
    if mm:
        st.loyalty_plan = mm.group(1).strip()

    # Limit and available sit, in that order, among the header values.
    head = text.split("BANCO DE COSTA RICA", 1)[0]
    vals = [dec(v) for v in re.findall(r"(?m)^" + BCR_AMT + r"$", head)]
    if len(vals) >= 2:
        st.credit_limit, st.available = vals[0], vals[1]
        closing = crc.get("closing_balance")
        if closing is not None and abs(st.credit_limit - st.available - closing) > Decimal("1.00"):
            warn(f"Credit limit {st.credit_limit:,.2f} minus available {st.available:,.2f} doesn't match "
                 f"the closing balance {closing:,.2f} - check the limit on the PDF.")
    else:
        warn("Couldn't find the credit limit.")

    # --- payments -------------------------------------------------------------
    pay_start = text.find("DETALLE DE PAGOS DEL PERIODO")
    pay_end = text.find("Total pagos recibidos")
    got = Decimal(0)
    if pay_start != -1 and pay_end != -1:
        for line in text[pay_start:pay_end].splitlines():
            # date, description, principal, interest, total, reference
            mm = re.match(BCR_DATE + r"\s+(.+?)\s+" + BCR_AMT + r"\s*" + BCR_AMT + r"\s*" + BCR_AMT + r"\d*$",
                          line.strip())
            if mm and _bcr_date(mm.group(1)):
                amt = abs(dec(mm.group(5)))
                st.movements.append(Movement(_bcr_date(mm.group(1)), mm.group(2).strip(), "CRC", amt,
                                             "payment", card_last4))
                got += amt
    if crc.get("payments_total") is not None and abs(got - crc["payments_total"]) > TOLERANCE:
        warn(f"Payment lines add up to {got:,.2f} but the statement shows {crc['payments_total']:,.2f}.")

    # --- purchases ------------------------------------------------------------
    buy_start = text.find("DETALLE COMPRAS DEL PERIODO")
    buy_end = text.find("Total de compras del periodo")
    if buy_start != -1 and buy_end != -1:
        total = Decimal(0)
        for line in text[buy_start:buy_end].splitlines():
            # date, merchant + place, country / currency code, amount, reference
            mm = re.match(BCR_DATE + r"\s+(.+?)\s+([A-Z]{2})\s*/\s*(\d{3})\s+" + BCR_AMT + r"\d*$", line.strip())
            if not mm or not _bcr_date(mm.group(1)):
                continue
            amt = dec(mm.group(5))
            st.movements.append(Movement(_bcr_date(mm.group(1)), mm.group(2).strip(), "CRC", amt,
                                         "purchase", card_last4))
            st.purchase_lines.append(("CRC", amt))
            total += amt
        printed = crc.get("purchases_total")
        if printed is not None and abs(total - printed) > TOLERANCE:
            warn(f"Purchase lines add up to {total:,.2f} but the statement total is {printed:,.2f} - "
                 f"a line may be missing.")
    else:
        warn("Couldn't find the purchases section.")

    # --- arithmetic cross-check -----------------------------------------------
    needed = ("previous_balance", "purchases_total", "interest_charged", "closing_balance")
    if all(crc.get(k) is not None for k in needed):
        expected = (crc["previous_balance"] - crc.get("payments_total", Decimal(0)) + crc["purchases_total"]
                    + crc["interest_charged"] + crc.get("voluntary_total", Decimal(0))
                    + crc.get("other_charges_total", Decimal(0)))
        if abs(expected - crc["closing_balance"]) > TOLERANCE:
            warn(f"Previous balance - payments + purchases + interest + charges is {expected:,.2f}, "
                 f"not the printed balance {crc['closing_balance']:,.2f}.")
    return [st]


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

PARSERS: Dict[str, Callable[[str], List[ParsedStatement]]] = {
    "BAC": parse_bac, "DAVIbank": parse_davibank, "Promerica": parse_promerica, "BCR": parse_bcr,
}


def detect_bank(text: str) -> Optional[str]:
    if "BANCO DE COSTA RICA" in text and "Nro. Tarjeta" in text:
        return "BCR"
    if "Promerica" in text and "XXXX-XXXX-XXXX-" in text:
        return "Promerica"
    if "DAVIbank" in text and "Número de Cuenta" in text:
        return "DAVIbank"
    if "BAC" in text and "Número de cuenta:" in text:
        return "BAC"
    return None


SUPPORTED_BANKS = ("BAC", "Promerica", "DAVIbank", "BCR")

DEBIT_STATEMENT_MESSAGE = ("This looks like a debit / savings account statement we can't read yet - "
                           "for debit accounts only BAC statements are supported.")


def looks_like_debit_account(text: str) -> bool:
    """A savings/checking (debit) account statement rather than a credit card one: every
    credit card statement prints a minimum payment and a credit limit; account statements
    print neither, but name the account type."""
    if re.search(r"pago\s+m[ií]nimo|l[ií]mite\s+de\s+cr[ée]dito", text, re.I):
        return False
    return re.search(r"ahorros?|d[ée]bito|cuenta\s+corriente|saldo\s+disponible", text, re.I) is not None


def parse_text(text: str) -> List[ParsedStatement]:
    if looks_like_debit_account(text):
        raise StatementError(DEBIT_STATEMENT_MESSAGE)
    bank = detect_bank(text)
    if not bank:
        raise StatementError("That doesn't look like a credit card statement from a supported bank (BAC, Promerica, DAVIbank, BCR).")
    try:
        statements = PARSERS[bank](text)
    except Exception:
        # A parser bug or a layout it has never seen: say so instead of crashing.
        logger.exception("The %s parser failed on an uploaded statement", bank)
        raise StatementError("Recognised the bank, but couldn't read this statement - "
                             "its layout may have changed. Nothing was saved.")
    if not statements:
        raise StatementError("Recognised the bank, but found no card accounts in it - "
                             "the statement layout may have changed.")
    # Without its month (from the cut date) there is nowhere to file it: nothing to save.
    statements = [s for s in statements if s.period]
    if not statements:
        raise StatementError("Recognised the bank, but couldn't find which month this statement is for - "
                             "its layout may have changed. Nothing was saved.")
    return statements


# ---------------------------------------------------------------------------
# Debit / savings accounts (BAC "Estado de cuenta" for cuentas bancarias)
# ---------------------------------------------------------------------------

@dataclass
class AccountMovement:
    """One line of a bank account statement."""
    date: date
    description: str
    amount: Decimal            # always positive
    is_credit: bool            # money in (salary, transfer received) vs. money out
    reference: str = ""


@dataclass
class DebitAccountStatement:
    bank: str = ""
    account_last4: str = ""
    iban: str = ""
    currency: str = ""
    brand: str = ""            # the debit card on the account, if any ("VISA")
    period: str = ""
    cut_date: Optional[date] = None
    previous_balance: Optional[Decimal] = None
    closing_balance: Optional[Decimal] = None
    debits_count: Optional[int] = None
    debits_total: Optional[Decimal] = None
    credits_count: Optional[int] = None
    credits_total: Optional[Decimal] = None
    movements: List[AccountMovement] = field(default_factory=list)
    warnings: List[str] = field(default_factory=list)

    @property
    def status(self) -> str:
        return "needs_review" if self.warnings else "ok"


_ES_MONTHS = {"ENE": 1, "FEB": 2, "MAR": 3, "ABR": 4, "MAY": 5, "JUN": 6, "JUL": 7,
              "AGO": 8, "SEP": 9, "SET": 9, "OCT": 10, "NOV": 11, "DIC": 12}
_ACCT_AMT = r"(\d[\d,]*\.\d{2}|\.\d{2})"
_MOVEMENT_LINE = re.compile(r"^\s*(\d{5,})\s+([A-Z]{3})/(\d{2})\s+(.+?)\s{2,}" + _ACCT_AMT + r"\s*$")


def _bac_debit_cut_date(text: str) -> Optional[date]:
    m = re.search(r"Fecha de corte:\s+(\d{2})/([A-Z]{3})/(\d{2})", text, re.I)
    if not m or m.group(2).upper() not in _ES_MONTHS:
        return None
    return date(2000 + int(m.group(3)), _ES_MONTHS[m.group(2).upper()], int(m.group(1)))


def parse_bac_debit(layout_text: str) -> List[DebitAccountStatement]:
    """BAC account statement, read from layout-preserving text (extract_text(layout=True)).

    One PDF lists every account the person has, each with a summary row (number and sum of
    debits and of credits, previous and closing balance) and its movements. Whether a line is
    a debit or a credit only shows in which column its amount sits, so each amount is assigned
    to the column header it ends closest to, then the whole account is checked against its
    printed summary - a mismatch leaves a warning instead of a guess."""
    cut = _bac_debit_cut_date(layout_text)
    accounts = []
    sections = re.split(r"(?m)^\s*Cuenta IBAN:", layout_text)[1:]
    for sec in sections:
        st = DebitAccountStatement(bank="BAC", cut_date=cut)
        warn = st.warnings.append
        iban = re.match(r"\s*(CR[\d ]+?)\s*$", sec.split("\n", 1)[0])
        st.iban = re.sub(r"\s", "", iban.group(1)) if iban else ""
        st.account_last4 = st.iban[-4:]
        cur = re.search(r"Moneda:\s+([A-ZÓ. ]+?)(?:\s{2,}|$)", sec, re.M)
        cur_name = cur.group(1).upper() if cur else ""
        st.currency = "USD" if ("DOLLAR" in cur_name or "DÓLAR" in cur_name) else "CRC" if "COLON" in cur_name else ""
        brand = re.search(r"Marca:[ \t]+([A-Z]+)", sec)
        st.brand = brand.group(1) if brand else ""
        if cut:
            st.period = f"{cut.year:04d}-{cut.month:02d}"

        summary = re.search(r"SALDO A LA FECHA\s*\n\s*(\d+)\s+" + _ACCT_AMT + r"\s+(\d+)\s+" + _ACCT_AMT
                            + r"\s+" + _ACCT_AMT + r"\s+" + _ACCT_AMT + r"\s+" + _ACCT_AMT, sec)
        if summary:
            st.debits_count, st.credits_count = int(summary.group(1)), int(summary.group(3))
            st.debits_total, st.credits_total = _num(summary.group(2)), _num(summary.group(4))
            st.previous_balance, st.closing_balance = _num(summary.group(6)), _num(summary.group(7))
        else:
            warn("Couldn't find the account's summary (debits, credits, balances).")

        debit_end = credit_end = None
        for line in sec.splitlines():
            if "REFERENCIA" in line and "DÉBITOS" in line and "CRÉDITOS" in line:
                debit_end = line.index("DÉBITOS") + len("DÉBITOS")
                credit_end = line.index("CRÉDITOS") + len("CRÉDITOS")
                continue
            m = _MOVEMENT_LINE.match(line)
            if not m or debit_end is None:
                continue
            month = _ES_MONTHS.get(m.group(2))
            if not month or not cut:
                warn(f"Couldn't read the date of: {m.group(4).strip()}")
                continue
            year = cut.year - 1 if month > cut.month else cut.year   # a December line on a January statement
            end = m.end(5)
            st.movements.append(AccountMovement(
                date=date(year, month, int(m.group(3))), description=re.sub(r"\s+", " ", m.group(4).strip()),
                amount=_num(m.group(5)), is_credit=abs(end - credit_end) < abs(end - debit_end),
                reference=m.group(1)))

        debits = [mv.amount for mv in st.movements if not mv.is_credit]
        credits = [mv.amount for mv in st.movements if mv.is_credit]
        if summary:
            if (len(debits), sum(debits, Decimal(0))) != (st.debits_count, st.debits_total):
                warn(f"Debits read ({len(debits)}, {sum(debits, Decimal(0)):,.2f}) don't match the printed "
                     f"summary ({st.debits_count}, {st.debits_total:,.2f}).")
            if (len(credits), sum(credits, Decimal(0))) != (st.credits_count, st.credits_total):
                warn(f"Credits read ({len(credits)}, {sum(credits, Decimal(0)):,.2f}) don't match the printed "
                     f"summary ({st.credits_count}, {st.credits_total:,.2f}).")
            if st.previous_balance - st.debits_total + st.credits_total != st.closing_balance:
                warn("Previous balance - debits + credits doesn't equal the closing balance.")
        if not st.currency:
            warn("Couldn't tell the account's currency.")
        accounts.append(st)
    return accounts


def parse_debit_pdf(pdf_bytes: bytes) -> List[DebitAccountStatement]:
    """Read a debit / savings account statement. Raises StatementError if it can't."""
    text = extract_text(pdf_bytes, layout=True)
    if not ("BAC" in text and "Cuenta IBAN:" in text):
        raise StatementError(DEBIT_STATEMENT_MESSAGE)
    try:
        accounts = parse_bac_debit(text)
    except Exception:
        logger.exception("The BAC debit parser failed on an uploaded statement")
        raise StatementError("Recognised a BAC account statement, but couldn't read it - "
                             "its layout may have changed. Nothing was saved.")
    if not accounts or not accounts[0].cut_date:
        raise StatementError("Recognised a BAC account statement, but couldn't find its accounts or "
                             "cut date - its layout may have changed. Nothing was saved.")
    return accounts


def parse_pdf(pdf_bytes: bytes) -> Tuple[str, List[ParsedStatement]]:
    text = extract_text(pdf_bytes)
    return text, parse_text(text)
