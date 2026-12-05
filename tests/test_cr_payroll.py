"""Costa Rica salary deductions (backend/cr_payroll.py), 2026 rates. Expected values worked
out by hand from the published rates (see the module docstring for sources)."""
from decimal import Decimal as D

import pytest

from backend.cr_payroll import monthly_income_tax, rates_for, salary_breakdown

BRACKETS = rates_for(2026)[1]["brackets"]


def amounts(result):
    return {line["key"]: line["amount"] for line in result["lines"]}


@pytest.mark.parametrize("gross, tax", [
    ("900000", "0"),                  # exempt
    ("918000", "0"),                  # exactly the exempt limit
    ("1000000", "8200"),              # (1,000,000 - 918,000) x 10%
    ("1500000", "65850"),             # 42,900 + (1,500,000 - 1,347,000) x 15%
    ("3000000", "322650"),            # 42,900 + 152,550 + (3,000,000 - 2,364,000) x 20% (127,200)
    ("5000000", "736300"),            # 42,900 + 152,550 + 472,600 + (5,000,000 - 4,727,000) x 25%
])
def test_income_tax_brackets_2026(gross, tax):
    assert monthly_income_tax(D(gross), BRACKETS) == D(tax)


def test_monthly_salary():
    r = salary_breakdown(D("1500000"), 2026)
    a = amounts(r)
    assert a["sem"] == D("82500.00") and a["ivm"] == D("64950.00") and a["banco_popular"] == D("15000.00")
    assert a["income_tax"] == D("65850.00")
    assert r["total_deductions"] == D("228300.00")       # 162,450 CCSS (10.83%) + 65,850 tax
    assert r["net"] == D("1271700.00")
    assert r["rates_year"] == 2026 and not r["outdated"]


def test_tax_credits_lower_the_tax_but_never_below_zero():
    assert amounts(salary_breakdown(D("1500000"), 2026, children=2, spouse=True))["income_tax"] == D("59840.00")
    assert amounts(salary_breakdown(D("920000"), 2026, children=3, spouse=True))["income_tax"] == D("0.00")


def test_biweekly_uses_the_month_total_for_tax():
    r = salary_breakdown(D("750000"), 2026, period="biweekly")
    a = amounts(r)
    assert a["income_tax"] == D("32925.00")             # half of the 1,500,000 month's 65,850
    assert sum(a[k] for k in ("sem", "ivm", "banco_popular")) == D("81225.00")
    assert r["net"] == D("635850.00")


def test_association_and_other_deductions():
    r = salary_breakdown(D("1000000"), 2026, association_pct=D("5"), other=D("25000"))
    a = amounts(r)
    assert a["association"] == D("50000.00") and a["other"] == D("25000.00")
    assert r["net"] == D("1000000") - D("108300") - D("8200") - D("50000") - D("25000")


def test_a_year_without_its_decree_uses_the_newest_rates_and_says_so():
    r = salary_breakdown(D("1500000"), 2027)
    assert r["rates_year"] == 2026 and r["outdated"]


def test_api(client):
    r = client.post("/api/income/salary-breakdown", json={"gross": "1500000", "date": "2026-12-15"})
    assert r.status_code == 200, r.text
    assert D(r.json()["net"]) == D("1271700")
    assert client.post("/api/income/salary-breakdown", json={"gross": "-5", "date": "2026-12-15"}).status_code == 422
    assert client.post("/api/income/salary-breakdown",
                       json={"gross": "1000", "date": "2026-12-15", "period": "weekly"}).status_code == 422
