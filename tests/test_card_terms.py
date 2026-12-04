"""card_terms.toml: rates and fees per card, refreshed by statement imports, editable
by hand, and preferred over the statement's own figures."""
from datetime import date

import tomlkit

from backend import card_terms
from tests.test_statements import _upload_with_card


def test_import_writes_terms_with_last_verified(client):
    card = _upload_with_card(client)
    doc = tomlkit.parse(card_terms.path().read_text())
    [entry] = doc["card"]
    assert entry["name"] == "Test Amex" and entry["bank"] == "BAC"
    assert entry["apr_crc"] == 35.88 and entry["apr_usd"] == 29.64
    assert entry["source"] == "statement 2026-09" and entry["last_verified"] == date.today()
    cost = client.get("/api/analytics/cost-of-debt").json()
    [c] = cost["cards"]
    assert c["card_id"] == card["id"] and c["terms_verified_on"] == date.today().isoformat()


def test_hand_edits_win_and_survive_older_statements(client):
    _upload_with_card(client)
    p = card_terms.path()
    doc = tomlkit.parse(p.read_text())
    entry = doc["card"][0]
    entry["apr_crc"] = 40.0                       # corrected by hand
    entry["installment_fee_pct"] = 12             # not on any statement
    entry["installment_months"] = 12
    entry.add(tomlkit.comment("checked with the bank"))
    p.write_text(tomlkit.dumps(doc))

    c = client.get("/api/analytics/cost-of-debt").json()["cards"][0]
    assert float(c["apr_crc"]) == 40 and float(c["installment_fee_pct"]) == 12 and c["installment_months"] == 12
    snap = client.get(f"/api/cards/{c['card_id']}/payoff-plan").json()["statement"]
    assert float(snap["annual_rate_crc"]) == 40

    # re-parsing the same (not newer) statement refreshes rates but keeps hand-only fields and comments
    client.post("/api/statements/reparse")
    text = p.read_text()
    entry = tomlkit.parse(text)["card"][0]
    assert entry["apr_crc"] == 35.88 and entry["installment_fee_pct"] == 12
    assert "checked with the bank" in text

    # an older statement never overwrites a newer one's numbers
    entry_doc = tomlkit.parse(text)
    entry_doc["card"][0]["statement_period"] = "2099-01"
    entry_doc["card"][0]["apr_crc"] = 1.0
    p.write_text(tomlkit.dumps(entry_doc))
    client.post("/api/statements/reparse")
    assert tomlkit.parse(p.read_text())["card"][0]["apr_crc"] == 1.0
