"""Promerica card statement parsing. Synthetic text in the same layout as the bank's
PDF (the real statement holds names and account numbers, so it is never committed)."""
from datetime import date
from decimal import Decimal

from backend import statement_parser as sp

SYNTHETIC = """
Banco Promerica de Costa Rica, S.A.
19/11/2026Fecha de Corte
XXXX-XXXX-XXXX-1234 TEST PERSON
XXXXX0000Número de Cuenta
04/12/2026 Total pago de contado:
04/12/2026Fecha límite pago mínimo
VISA EMERALD INFINITE DUAL
Total de compras del periodo de al      312,450.10          143.52
Total pago minimo    Total pago contado  9,820.00  12.00  318,430.10  143.37
SALDO AL CORTE POR RUBRO
 317,740.10
 143.52 5,112.40  1.10
US$COLONESTASA INTERES 
TOTAL
ANUALIZADA
TASA 
ANUAL
MAXIMA (TAM)
 36.23%
 29.96%
 36.48%
 30.11%
"""


def test_detects_promerica_and_reads_core_fields():
    assert sp.detect_bank(SYNTHETIC) == "Promerica"
    st = sp.parse_text(SYNTHETIC)[0]
    assert st.bank == "Promerica"
    assert st.card_last4s == ["1234"]
    assert st.account_last4 == "0000"
    assert st.cut_date == date(2026, 11, 19)
    assert st.period == "2026-11"
    assert st.min_due_date == date(2026, 12, 4)
    assert st.cash_due_date == date(2026, 12, 4)
    assert st.amounts["CRC"]["min_payment"] == Decimal("9820.00")
    assert st.amounts["USD"]["min_payment"] == Decimal("12.00")
    assert st.amounts["CRC"]["cash_payment"] == Decimal("318430.10")
    assert st.amounts["USD"]["cash_payment"] == Decimal("143.37")
    assert st.amounts["CRC"]["purchases_total"] == Decimal("312450.10")
    assert st.amounts["CRC"]["closing_balance"] == Decimal("317740.10")
    assert st.amounts["USD"]["closing_balance"] == Decimal("143.52")
    assert st.amounts["CRC"]["apr"] == Decimal("36.23")
    assert st.amounts["USD"]["apr"] == Decimal("29.96")


def test_interest_is_flagged_not_guessed():
    st = sp.parse_text(SYNTHETIC)[0]
    assert st.status == "needs_review"
    assert "Interest and insurance" in st.warnings[-1]
