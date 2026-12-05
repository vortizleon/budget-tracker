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
    py/backend.zip         the backend, unchanged (one download instead of one per file)
    py/wheels/*.whl        the pinned PyPI packages, fetched here once and checked against
                           PyPI's SHA-256, so visitors never ask PyPI to resolve anything
    py/manifest.json       which archive, packages and wheels the worker loads

Wheels are cached in web/.wheel-cache/ (gitignored) between local builds; --no-wheels
skips them and the worker falls back to installing the pins from PyPI (slower).
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Pyodide ships these already built for WebAssembly (their versions are Pyodide's).
# pydantic: Pyodide 314.0.8 has 2.12.5 - 2.13.x needs a newer compiled pydantic-core.
BUNDLED = ["pydantic", "jinja2", "python-dateutil", "anyio", "micropip"]

# Not in requirements.txt but must match what pip resolves for it locally: micropip's own
# pick was older and broke (fastapi 0.142's telemetry calls the newer opentelemetry API).
TRANSITIVE_PINS = ["starlette==1.7.0", "opentelemetry-api==1.45.0", "annotated-doc==0.0.5"]

# requirements.txt entries the browser can't or needn't use.
SKIP = {
    "uvicorn",                     # no server: the worker calls the app directly
    "alembic",                     # not imported by the app at runtime
    "google-auth", "google-auth-oauthlib", "google-auth-httplib2", "google-api-python-client",  # Gmail: stubbed
    "pydantic", "jinja2", "python-dateutil",   # BUNDLED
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


WHEEL_CACHE = ROOT / "web" / ".wheel-cache"


def fetch_url(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=60) as response:
        return response.read()


def fetch_wheels(pins, dest: Path, cache: Path = WHEEL_CACHE) -> list:
    """Download the pure-Python wheel of each name==version pin into dest and return the
    file names. Each file must match the SHA-256 PyPI publishes for it, cached or not."""
    dest.mkdir(parents=True, exist_ok=True)
    cache.mkdir(parents=True, exist_ok=True)
    names = []
    for pin in pins:
        name, _, version = pin.partition("==")
        if not version:
            raise SystemExit(f"{pin}: the browser build needs exact pins (name==version)")
        release = json.loads(fetch_url(f"https://pypi.org/pypi/{name}/{version}/json"))
        wheels = [f for f in release["urls"] if f["packagetype"] == "bdist_wheel"
                  and f["filename"].endswith("-none-any.whl")]
        if not wheels:
            raise SystemExit(f"{pin} has no pure-Python wheel on PyPI - it can't run in the browser")
        info = wheels[0]
        cached = cache / info["filename"]
        data = cached.read_bytes() if cached.exists() else fetch_url(info["url"])
        if hashlib.sha256(data).hexdigest() != info["digests"]["sha256"]:
            cached.unlink(missing_ok=True)
            raise SystemExit(f"{info['filename']}: SHA-256 doesn't match PyPI's - not shipping it")
        cached.write_bytes(data)
        (dest / info["filename"]).write_bytes(data)
        names.append(info["filename"])
    return names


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


def build(out: Path, base: str, password: str = "", wheels: bool = True) -> None:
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

    files = [f"backend/{src.name}" for src in sorted((ROOT / "backend").glob("*.py"))]
    (out / "py").mkdir()
    with zipfile.ZipFile(out / "py" / "backend.zip", "w", zipfile.ZIP_DEFLATED) as archive:
        for file in files:
            # Fixed timestamps: the same sources give the same archive (and build id) on
            # any checkout, so an unchanged deploy doesn't make every visitor refresh.
            info = zipfile.ZipInfo(file, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, (ROOT / file).read_bytes())
    packages = requirement_pins() + TRANSITIVE_PINS
    wheel_files = fetch_wheels(packages, out / "py" / "wheels") if wheels else []
    manifest = {"bundled": BUNDLED, "packages": packages, "files": files, "archive": "py/backend.zip",
                "wheels": [f"py/wheels/{name}" for name in wheel_files]}
    # Build id: changes whenever the worker, the backend or the package set changes. The
    # worker carries it too, so a cached worker can tell it's older than the deployed site.
    worker = (ROOT / "web" / "worker.js").read_text(encoding="utf8")
    digest = hashlib.sha256(worker.encode("utf8") + json.dumps(manifest, sort_keys=True).encode("utf8")
                            + (out / "py" / "backend.zip").read_bytes())
    manifest["build"] = digest.hexdigest()[:12]
    assert worker.count('const BUILD = "dev";') == 1
    (out / "web").mkdir()
    (out / "web" / "worker.js").write_text(worker.replace('const BUILD = "dev";', f'const BUILD = "{manifest["build"]}";'),
                                           encoding="utf8")
    (out / "py" / "manifest.json").write_text(json.dumps(manifest, indent=2))
    print(f"Built {out} (base {base}{', password gate' if password else ''}): "
          f"{len(files)} backend files in one archive, packages {packages}"
          + (f", {len(wheel_files)} wheels shipped" if wheels else ", wheels from PyPI at runtime"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("out", type=Path)
    parser.add_argument("--base", default="/")
    parser.add_argument("--no-wheels", action="store_true", help="don't ship wheels (the browser installs from PyPI)")
    args = parser.parse_args()
    build(args.out.resolve(), args.base, os.environ.get("WEB_PASSWORD", ""), wheels=not args.no_wheels)
