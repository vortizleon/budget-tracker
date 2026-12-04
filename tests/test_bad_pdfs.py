"""Uploading a PDF the app can't read must never crash it: every case answers with a
clear message (422), stores nothing half-done, and the app keeps working."""
import pytest

from backend import card_terms, statement_parser as sp
from statement_fixtures import make_pdf, statement_text

FILLER = "Lorem ipsum dolor sit amet, consectetur adipiscing elit. " * 10


def upload(client, data, name="s.pdf"):
    return client.post("/api/statements/upload", files={"file": (name, data, "application/pdf")})


def assert_rejected(client, r, fragment):
    assert r.status_code == 422, r.text
    assert fragment in r.json()["detail"]
    assert client.get("/api/statements").json() == []          # nothing half-stored
    assert client.get("/api/debt/positions").status_code == 200  # app still fine


@pytest.mark.parametrize("data", [b"", b"not a pdf at all", b"%PDF-1.7\n garbage \n%%EOF", bytes(range(256)) * 50])
def test_not_a_pdf(client, data):
    assert_rejected(client, upload(client, data), "PDF")


def test_pdf_from_a_bank_without_a_parser(client):
    r = upload(client, make_pdf("Banco Imaginario S.A.\nEstado de cuenta\n" + FILLER))
    assert_rejected(client, r, "supported bank")


def test_debit_account_statement_is_explained(client):
    # A savings / debit account statement: no minimum payment, no credit limit.
    text = ("BAC Credomatic\nEstado de cuenta\nCuenta de ahorros\nNúmero de cuenta: 123456789\n"
            "Saldo disponible 150,000.00\n" + FILLER)
    assert_rejected(client, upload(client, make_pdf(text)), "debit")


def test_credit_statements_are_not_mistaken_for_debit():
    assert not sp.looks_like_debit_account(statement_text())


def test_recognised_bank_but_unreadable_layout(client):
    # Looks like Promerica, but none of the fields are there.
    r = upload(client, make_pdf("Banco Promerica\nXXXX-XXXX-XXXX-1234\n" + FILLER))
    assert_rejected(client, r, "which month")


def test_parser_bug_is_caught_and_rolled_back(client, monkeypatch):
    def broken(text):
        raise IndexError("boom")
    monkeypatch.setitem(sp.PARSERS, "BAC", broken)
    r = upload(client, make_pdf(statement_text()))
    assert_rejected(client, r, "couldn't read")


def test_failure_while_saving_rolls_back(client, monkeypatch):
    from backend import statements
    monkeypatch.setattr(statements, "import_movements", lambda *a, **k: 1 / 0)
    r = upload(client, make_pdf(statement_text()))
    assert_rejected(client, r, "couldn't read")


def test_broken_card_terms_file_does_not_break_anything(client):
    card_terms.path().write_text("this is = = not toml [[[")
    r = upload(client, make_pdf(statement_text()))
    assert r.status_code == 200, r.text
    assert any("card_terms.toml" in w for w in r.json()["statements"][0]["warnings"])
    assert client.get("/api/analytics/cost-of-debt").status_code == 200
    assert card_terms.path().read_text() == "this is = = not toml [[["   # the hand-edited file is left alone


def test_any_unexpected_error_answers_with_a_readable_message(monkeypatch):
    from fastapi.testclient import TestClient
    from backend import api, debt
    monkeypatch.setattr(debt, "get_positions", lambda *a, **k: 1 / 0)
    with TestClient(api.app, raise_server_exceptions=False) as c:
        r = c.get("/api/debt/positions")
    assert r.status_code == 500 and "server log" in r.json()["detail"]
