"""Costa Rica: from a salaried employee's gross pay to what actually arrives.

Deductions (all on the gross salary):
- CCSS, worker's share: SEM (health) 5.50%, IVM (pension) 4.33% and Banco Popular (LPT)
  1.00% = 10.83%. IVM went from 4.17% to 4.33% on 2026-01-01 and stays there until
  2028-12-31 (CCSS reform of the IVM regime).
- Income tax on salaries (impuesto al salario), monthly brackets for 2026 from Decreto
  Ejecutivo 45333-H (La Gaceta 229, 2025-12-05): exempt up to 918,000; 10% up to
  1,347,000; 15% up to 2,364,000; 20% up to 4,727,000; 25% above. Tax credits per month:
  1,710 per child, 2,590 for a spouse (they lower the tax, never below zero).
- Optional: the solidarity association (asociación solidarista, a % of gross) and other
  fixed deductions (loans, savings, garnishments) the person types in.

Paid twice a month: tax is worked out on the month's total and split per payment, as
employers usually do. Aguinaldo is exempt from both and is logged as an extra, not here.

A new year needs its decree: add RATES[<year>]. Dates past the newest year use the newest
rates and say so (`outdated`).
"""
from decimal import Decimal, ROUND_HALF_UP
from typing import Optional

D = Decimal

RATES = {
    2026: {
        "ccss": [("sem", D("5.50")), ("ivm", D("4.33")), ("banco_popular", D("1.00"))],
        # (upper limit of the bracket or None, rate) - monthly colones
        "brackets": [(D("918000"), D("0")), (D("1347000"), D("0.10")), (D("2364000"), D("0.15")),
                     (D("4727000"), D("0.20")), (None, D("0.25"))],
        "credit_child": D("1710"),
        "credit_spouse": D("2590"),
        "source": "CCSS (IVM 4.33% from 2026) and Decreto 45333-H (La Gaceta 229, 2025-12-05)",
    },
}

PERIODS = {"monthly": 1, "biweekly": 2}


def money(value: Decimal) -> Decimal:
    return value.quantize(D("0.01"), rounding=ROUND_HALF_UP)


def monthly_income_tax(monthly_gross: Decimal, brackets) -> Decimal:
    tax, lower = D("0"), D("0")
    for upper, rate in brackets:
        top = monthly_gross if upper is None else min(monthly_gross, upper)
        if top > lower:
            tax += (top - lower) * rate
        if upper is None or monthly_gross <= upper:
            break
        lower = upper
    return tax


def rates_for(year: int):
    """(year used, rates, outdated): the newest table not after `year`."""
    known = sorted(RATES)
    usable = [y for y in known if y <= year] or known[:1]
    used = usable[-1]
    return used, RATES[used], year > known[-1]


def salary_breakdown(gross: Decimal, year: int, period: str = "monthly", children: int = 0,
                     spouse: bool = False, association_pct: Decimal = D("0"),
                     other: Decimal = D("0")) -> dict:
    """Deductions for one payment of `gross` colones (one month, or half of one)."""
    if period not in PERIODS:
        raise ValueError(f"period must be one of {sorted(PERIODS)}")
    used_year, rates, outdated = rates_for(year)
    per_month = PERIODS[period]
    gross = D(gross)

    lines = [{"key": key, "rate": rate, "amount": money(gross * rate / 100)} for key, rate in rates["ccss"]]

    tax = monthly_income_tax(gross * per_month, rates["brackets"])
    credits = rates["credit_child"] * max(children, 0) + (rates["credit_spouse"] if spouse else D("0"))
    tax = max(tax - credits, D("0")) / per_month
    lines.append({"key": "income_tax", "rate": None, "amount": money(tax)})

    if association_pct:
        lines.append({"key": "association", "rate": D(association_pct),
                      "amount": money(gross * D(association_pct) / 100)})
    if other:
        lines.append({"key": "other", "rate": None, "amount": money(D(other))})

    total = sum((line["amount"] for line in lines), D("0"))
    return {
        "gross": money(gross),
        "lines": lines,
        "total_deductions": money(total),
        "net": money(gross - total),
        "rates_year": used_year,
        "outdated": outdated,
        "source": rates["source"],
    }
