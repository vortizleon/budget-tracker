"""Build the browser-only version of the app: a static site that runs the backend in the
visitor's browser (Pyodide / WebAssembly). Nothing is uploaded anywhere: the site is plain
files, and each visitor's data stays in their own browser (IndexedDB).

    python web/build.py OUT_DIR [--base /budget-tracker/]

--base is the folder the site is served from ("/" for a local test, "/<repo>/" on GitHub
Pages). If the WEB_PASSWORD environment variable is set, the page asks for that password
once per browser (only its SHA-256 goes into the site). That is a gate against casual
visitors, not security: the site and this repo are public, and anyone can read the check.
Each person's data never leaves their browser either way. Standard library only. Local test:

    python web/build.py /tmp/site && python -m http.server 8765 -d /tmp/site
    # open http://127.0.0.1:8765/

Layout of OUT_DIR:
    index.html, 404.html   frontend/templates/index.html, static paths made relative, plus
                           <base> and webapp.js (404.html: GitHub Pages serves it for
                           any unknown path)
    <view>/index.html      the same page once per view (budgets/, categories/, ...: the
                           backend's SPA_VIEWS), so opening or reloading /categories works
                           on any static server, `python -m http.server` included
    static/                frontend/static
    web/worker.js          the Web Worker that runs Python
    py/backend/*.py        the backend, unchanged
    py/manifest.json       which files the worker loads and which packages it installs
"""
import argparse
import hashlib
import json
import os
import re
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Pyodide ships these already built for WebAssembly (their versions are Pyodide's).
# pydantic: Pyodide 314.0.8 has 2.12.5 - 2.13.x needs a newer compiled pydantic-core.
BUNDLED = ["pydantic", "lxml", "jinja2", "python-dateutil", "anyio", "micropip"]

# Not in requirements.txt but must match what pip resolves for it locally: micropip's own
# pick was older and broke (fastapi 0.142's telemetry calls the newer opentelemetry API).
TRANSITIVE_PINS = ["starlette==1.7.0", "opentelemetry-api==1.45.0", "annotated-doc==0.0.5"]

# requirements.txt entries the browser can't or needn't use.
SKIP = {
    "uvicorn",                     # no server: the worker calls the app directly
    "alembic",                     # not imported by the app at runtime
    "google-auth", "google-auth-oauthlib", "google-auth-httplib2", "google-api-python-client",  # Gmail: stubbed
    "pydantic", "lxml", "jinja2", "python-dateutil",   # BUNDLED
}


def requirement_pins():
    """Pure-Python pins from requirements.txt, installed by micropip from PyPI."""
    pins = []
    for line in (ROOT / "requirements.txt").read_text().splitlines():
        line = line.split("#")[0].strip()
        if not line:
            continue
        name = re.split(r"[\[=<>!~ ]", line, maxsplit=1)[0].lower()
        if name not in SKIP:
            pins.append(re.sub(r"\[.*?\]", "", line))
    return pins


PASSWORD_SALT = "budget-tracker-web:"      # same prefix in webapp.js


def password_hash(password: str) -> str:
    return hashlib.sha256((PASSWORD_SALT + password).encode("utf8")).hexdigest()


def page(base: str, password: str = "") -> str:
    html = (ROOT / "frontend" / "templates" / "index.html").read_text(encoding="utf8")
    html = html.replace('"/static/', '"static/')
    # Sidebar links: /budgets -> budgets, / -> ./ (resolved against <base>).
    html = re.sub(r'href="/([a-z-]*)"', lambda m: f'href="{m.group(1) or "./"}"', html)
    head = (f'<head>\n    <base href="{base}">\n'
            f'    <script>window.APP_BASE = {json.dumps(base)};'
            + (f' window.APP_PASSWORD_SHA256 = {json.dumps(password_hash(password))};' if password else '')
            + '</script>\n'
            f'    <script src="static/js/webapp.js"></script>')
    assert html.count("<head>") == 1
    return html.replace("<head>", head, 1)


def spa_views() -> list:
    """The view URLs the local server answers (backend/api.py SPA_VIEWS), read as text so
    this script stays standard-library only."""
    src = (ROOT / "backend" / "api.py").read_text(encoding="utf8")
    match = re.search(r"^SPA_VIEWS = \[(.*?)\]", src, re.M | re.S)
    if not match:
        raise SystemExit("couldn't find SPA_VIEWS in backend/api.py")
    return re.findall(r'"([a-z-]+)"', match.group(1))


def build(out: Path, base: str, password: str = "") -> None:
    if not (base.startswith("/") and base.endswith("/")):
        raise SystemExit("--base must start and end with '/', e.g. /budget-tracker/")
    if out.exists():
        # Only ever replace an earlier build, never some other folder given by mistake.
        if any(out.iterdir()) and not (out / "py" / "manifest.json").exists():
            raise SystemExit(f"{out} isn't empty and isn't an earlier build - pick another folder.")
        shutil.rmtree(out)
    out.mkdir(parents=True)

    html = page(base, password)
    (out / "index.html").write_text(html, encoding="utf8")
    (out / "404.html").write_text(html, encoding="utf8")
    for view in spa_views():                    # /categories -> categories/index.html
        (out / view).mkdir()
        (out / view / "index.html").write_text(html, encoding="utf8")
    (out / ".nojekyll").write_text("")          # serve folders/files as they are

    shutil.copytree(ROOT / "frontend" / "static", out / "static",
                    ignore=shutil.ignore_patterns("__pycache__", ".DS_Store"))
    (out / "web").mkdir()
    shutil.copy2(ROOT / "web" / "worker.js", out / "web" / "worker.js")

    files = []
    for src in sorted((ROOT / "backend").glob("*.py")):
        dest = out / "py" / "backend" / src.name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dest)
        files.append(f"backend/{src.name}")
    manifest = {"bundled": BUNDLED, "packages": requirement_pins() + TRANSITIVE_PINS, "files": files}
    (out / "py" / "manifest.json").write_text(json.dumps(manifest, indent=2))
    print(f"Built {out} (base {base}{', password gate' if password else ''}): "
          f"{len(files)} backend files, packages {manifest['packages']}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("out", type=Path)
    parser.add_argument("--base", default="/")
    args = parser.parse_args()
    build(args.out.resolve(), args.base, os.environ.get("WEB_PASSWORD", ""))
