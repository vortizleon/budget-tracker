"""'+ Default categories': adds only the missing defaults and never touches existing ones."""
from backend import crud


def test_adds_all_defaults_to_an_empty_app(client):
    added = client.post("/api/categories/defaults").json()["added"]
    assert added == [name for name, *_ in crud.DEFAULT_CATEGORIES]
    names = {c["name"] for c in client.get("/api/categories").json()}
    assert set(added) <= names


def test_skips_existing_and_keeps_their_edits(client):
    client.post("/api/categories", json={"name": "supermarket", "category_type": "expense", "color": "#000000", "icon": "🛒"})
    added = client.post("/api/categories/defaults").json()["added"]
    assert "Supermarket" not in added
    mine = [c for c in client.get("/api/categories").json() if c["name"].lower() == "supermarket"]
    assert len(mine) == 1 and mine[0]["icon"] == "🛒"
    # Running it again adds nothing.
    assert client.post("/api/categories/defaults").json()["added"] == []
