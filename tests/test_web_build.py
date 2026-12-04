"""The browser-only build (web/build.py + web/worker.js): what it ships and what the worker
needs. Running it in a browser is checked by hand / headless Chrome, not here."""
import importlib.util
import json
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("web_build", ROOT / "web" / "build.py")
web_build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(web_build)


@pytest.fixture(scope="module")
def site(tmp_path_factory):
    out = tmp_path_factory.mktemp("site") / "out"
    web_build.build(out, "/budget-tracker/")
    return out


def test_page_is_relative_to_the_base_and_loads_the_bridge_first(site):
    html = (site / "index.html").read_text(encoding="utf8")
    assert '<base href="/budget-tracker/">' in html
    assert '"/static/' not in html
    assert html.count('href="/') == 1          # only <base>: sidebar links resolve against it
    assert html.index("static/js/webapp.js") < html.index("static/js/api.js")
    assert (site / "404.html").read_text(encoding="utf8") == html     # GitHub Pages: reload on /budgets
    # Opening /categories etc. directly works on any static server (python -m http.server too).
    from backend.api import SPA_VIEWS
    for view in SPA_VIEWS:
        assert (site / view / "index.html").read_text(encoding="utf8") == html
    assert (site / "static" / "js" / "app.js").exists() and (site / "web" / "worker.js").exists()


def test_manifest_ships_every_backend_file_and_every_requirement(site):
    manifest = json.loads((site / "py" / "manifest.json").read_text())
    assert manifest["files"] == sorted(f"backend/{p.name}" for p in (ROOT / "backend").glob("*.py"))
    installed = {re.split(r"[=<>]", p)[0].lower() for p in manifest["packages"]}
    for line in (ROOT / "requirements.txt").read_text().splitlines():
        line = line.split("#")[0].strip()
        if line:
            name = re.split(r"[\[=<>!~ ]", line, maxsplit=1)[0].lower()
            assert name in installed or name in web_build.SKIP, f"{name}: install it in the browser or add it to SKIP"


def test_refuses_to_wipe_a_folder_that_is_not_a_build(tmp_path):
    (tmp_path / "notes.txt").write_text("keep me")
    with pytest.raises(SystemExit):
        web_build.build(tmp_path, "/")
    assert (tmp_path / "notes.txt").exists()


def test_worker_stubs_every_google_import_of_gmail_client():
    worker = (ROOT / "web" / "worker.js").read_text(encoding="utf8")
    source = (ROOT / "backend" / "gmail_client.py").read_text(encoding="utf8")
    imports = re.findall(r"^from (google\S*) import (.+)$", source, re.M)
    assert imports
    for module, names in imports:
        stub = re.search(r'_stub\("' + re.escape(module) + r'"(.*)\)', worker)
        assert stub, f"web/worker.js has no stub for {module}"
        for name in (n.strip() for n in names.split(",")):
            assert f"{name}=" in stub.group(1), f"web/worker.js: stub {module} lacks {name}"


def test_password_gate_ships_only_a_hash(tmp_path):
    web_build.build(tmp_path / "out", "/", password="open sesame")
    html = (tmp_path / "out" / "index.html").read_text(encoding="utf8")
    assert web_build.password_hash("open sesame") in html and "open sesame" not in html


def test_no_password_no_gate(site):
    assert "APP_PASSWORD_SHA256" not in (site / "index.html").read_text(encoding="utf8")
