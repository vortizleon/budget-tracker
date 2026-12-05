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
    web_build.build(out, "/budget-tracker/", wheels=False)     # wheels: no network in tests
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
    # The backend ships as one archive with exactly those files, unchanged.
    import zipfile
    with zipfile.ZipFile(site / manifest["archive"]) as archive:
        assert sorted(archive.namelist()) == manifest["files"]
        assert archive.read("backend/api.py") == (ROOT / "backend" / "api.py").read_bytes()
    assert manifest["wheels"] == []           # built with wheels=False: the worker uses PyPI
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
    web_build.build(tmp_path / "out", "/", password="open sesame", wheels=False)
    html = (tmp_path / "out" / "index.html").read_text(encoding="utf8")
    assert web_build.password_hash("open sesame") in html and "open sesame" not in html


def test_no_password_no_gate(site):
    assert "APP_PASSWORD_SHA256" not in (site / "index.html").read_text(encoding="utf8")


# --- Wheels shipped with the site (PyPI faked: no network in tests) ---

def fake_pypi(monkeypatch, files):
    """files: {(name, version): (filename, bytes, published_sha256)}"""
    import hashlib
    calls = []

    def fetch(url):
        calls.append(url)
        for (name, version), (filename, data, sha) in files.items():
            if url == f"https://pypi.org/pypi/{name}/{version}/json":
                return json.dumps({"urls": [
                    {"packagetype": "sdist", "filename": f"{name}-{version}.tar.gz", "url": "x", "digests": {"sha256": "0"}},
                    {"packagetype": "bdist_wheel", "filename": filename, "url": f"https://files/{filename}",
                     "digests": {"sha256": sha or hashlib.sha256(data).hexdigest()}},
                ]}).encode()
            if url == f"https://files/{filename}":
                return data
        raise AssertionError(url)

    monkeypatch.setattr(web_build, "fetch_url", fetch)
    return calls


def test_wheels_are_fetched_checked_and_cached(tmp_path, monkeypatch):
    calls = fake_pypi(monkeypatch, {("demo", "1.0"): ("demo-1.0-py3-none-any.whl", b"wheel bytes", None)})
    names = web_build.fetch_wheels(["demo==1.0"], tmp_path / "out", cache=tmp_path / "cache")
    assert names == ["demo-1.0-py3-none-any.whl"]
    assert (tmp_path / "out" / names[0]).read_bytes() == b"wheel bytes"
    calls.clear()
    web_build.fetch_wheels(["demo==1.0"], tmp_path / "out2", cache=tmp_path / "cache")
    assert calls == ["https://pypi.org/pypi/demo/1.0/json"]       # the file came from the cache


def test_wheel_with_wrong_hash_is_refused(tmp_path, monkeypatch):
    fake_pypi(monkeypatch, {("demo", "1.0"): ("demo-1.0-py3-none-any.whl", b"tampered", "f" * 64)})
    with pytest.raises(SystemExit, match="SHA-256"):
        web_build.fetch_wheels(["demo==1.0"], tmp_path / "out", cache=tmp_path / "cache")
    assert not (tmp_path / "out" / "demo-1.0-py3-none-any.whl").exists()
    assert not (tmp_path / "cache" / "demo-1.0-py3-none-any.whl").exists()


def test_compiled_only_package_is_refused(tmp_path, monkeypatch):
    fake_pypi(monkeypatch, {("fast", "2.0"): ("fast-2.0-cp313-cp313-macosx_11_0_arm64.whl", b"x", None)})
    with pytest.raises(SystemExit, match="pure-Python"):
        web_build.fetch_wheels(["fast==2.0"], tmp_path / "out", cache=tmp_path / "cache")


def test_unpinned_requirement_is_refused(tmp_path):
    with pytest.raises(SystemExit, match="exact pins"):
        web_build.fetch_wheels(["demo>=1"], tmp_path / "out", cache=tmp_path / "cache")


def test_pages_workflow_ships_wheels():
    workflow = (ROOT / ".github" / "workflows" / "pages.yml").read_text(encoding="utf8")
    assert "web/build.py" in workflow and "--no-wheels" not in workflow


# --- A cached worker from an older deploy must notice and refresh, not fail ---

def test_worker_and_manifest_carry_the_same_build_id(site):
    manifest = json.loads((site / "py" / "manifest.json").read_text())
    worker = (site / "web" / "worker.js").read_text(encoding="utf8")
    assert re.fullmatch(r"[0-9a-f]{12}", manifest["build"])
    assert f'const BUILD = "{manifest["build"]}";' in worker and 'const BUILD = "dev"' not in worker
    assert "m.build !== BUILD" in worker and '"stale"' in worker


def test_build_id_is_stable_for_the_same_sources(site, tmp_path):
    import os, time
    os.utime(ROOT / "backend" / "api.py", (time.time(), time.time()))      # a fresh checkout
    web_build.build(tmp_path / "again", "/budget-tracker/", wheels=False)
    first = json.loads((site / "py" / "manifest.json").read_text())["build"]
    assert json.loads((tmp_path / "again" / "py" / "manifest.json").read_text())["build"] == first


def test_page_refreshes_once_on_a_stale_worker():
    webapp = (ROOT / "frontend" / "static" / "js" / "webapp.js").read_text(encoding="utf8")
    assert "data.type === 'stale'" in webapp and "cache: 'reload'" in webapp
    assert "REFRESHED_KEY" in webapp          # one try per tab session, no reload loop
