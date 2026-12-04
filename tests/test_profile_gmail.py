"""A named profile (a friend's data, maybe shared over a tunnel) must never reach the owner's Gmail."""
import pytest

from backend import gmail_client


@pytest.fixture
def profile_mode(monkeypatch):
    monkeypatch.setattr(gmail_client, "GMAIL_DISABLED", True)


@pytest.mark.parametrize("method,path", [
    ("post", "/api/sync/trigger"),
    ("get", "/api/sync/status"),
    ("get", "/api/settings/credentials"),
    ("post", "/api/settings/credentials"),
    ("get", "/api/gmail/status"),
    ("post", "/api/maintenance/reconnect-gmail"),
    ("get", "/api/email-sources"),
])
def test_gmail_routes_are_closed_in_a_profile(client, profile_mode, method, path):
    assert getattr(client, method)(path).status_code == 403


def test_normal_routes_still_work_in_a_profile(client, profile_mode):
    assert client.get("/api/cards").status_code == 200


def test_gmail_client_refuses_in_a_profile(profile_mode):
    with pytest.raises(RuntimeError):
        gmail_client.GmailClient()


def test_gmail_routes_open_without_a_profile(client):
    assert client.get("/api/settings/credentials").status_code == 200
