// Browser-only build: the app's own backend (FastAPI + SQLAlchemy + SQLite, backend/*.py
// unchanged) runs in this Web Worker on Pyodide (CPython compiled to WebAssembly). The page's
// fetch("/api/...") calls are handed here by web/shim.js; nothing leaves the browser.
//
// Data: /data/budgeting.db (and card_terms.toml) in IndexedDB (Emscripten IDBFS), saved
// after every request. Gmail can't work here (it needs a Google login on a server), so its
// libraries are replaced by stubs and its routes answer 403, as in a named profile.
//
// Versions: Pyodide 314.0.8 (Python 3.14, MPL-2.0) from jsDelivr. Python packages come
// from py/manifest.json, written by web/build.py from requirements.txt; their wheels and
// the backend (py/backend.zip) are served by the site itself.
import { loadPyodide } from "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs";

// Set by web/build.py, also written into py/manifest.json. GitHub Pages lets browsers keep
// files for 10 minutes, so right after a deploy this (cached) worker can meet a newer
// manifest whose files it doesn't know: then it asks the page to refresh instead of failing.
const BUILD = "dev";

const PYODIDE_URL = "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/";
const ROOT = new URL("../", import.meta.url);        // the site root, next to py/ and static/

const BOOT = `
import os, sys, types
os.environ["DATABASE_URL"] = "sqlite:////data/budgeting.db"
sys.path.insert(0, "/app")

# --- Gmail: not available in the browser. Stubs so backend.gmail_client imports. ---
class _NoGmail:
    def __init__(self, *args, **kwargs):
        raise RuntimeError("Gmail isn't available in the browser version.")
    @classmethod
    def from_authorized_user_file(cls, *args, **kwargs):
        raise RuntimeError("Gmail isn't available in the browser version.")
    from_authorized_user_info = from_client_secrets_file = from_client_config = from_authorized_user_file

class _GoogleError(Exception):
    pass

def _stub(name, **attrs):
    module = types.ModuleType(name)
    module.__dict__.update(attrs)
    sys.modules[name] = module

for _name in ("google", "google.auth", "google.auth.transport", "google.oauth2",
              "google_auth_oauthlib", "googleapiclient"):
    _stub(_name)
_stub("google.auth.transport.requests", Request=_NoGmail)
_stub("google.oauth2.credentials", Credentials=_NoGmail)
_stub("google.auth.exceptions", RefreshError=_GoogleError, TransportError=_GoogleError)
_stub("google_auth_oauthlib.flow", InstalledAppFlow=_NoGmail)
_stub("googleapiclient.discovery", build=_NoGmail)
_stub("googleapiclient.errors", HttpError=_GoogleError)

# --- No threads in WebAssembly: run FastAPI's "def" handlers inline. ---
import anyio.to_thread

async def _run_inline(func, *args, abandon_on_cancel=False, cancellable=None, limiter=None):
    return func(*args)

anyio.to_thread.run_sync = _run_inline

from backend import gmail_client
gmail_client.GMAIL_DISABLED = True
from backend.api import app
from backend.database import init_db, engine
init_db()

# --- Minimal ASGI client: one HTTP request in, (status, headers, body) out. ---
import asyncio
from js import Object, Uint8Array
from pyodide.ffi import to_js

async def handle(method, path, query, headers, body):
    body = bytes(body.to_py()) if body is not None else b""
    scope = {
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1",
        "method": method, "scheme": "http", "path": path, "raw_path": path.encode(),
        "query_string": query.encode(), "root_path": "",
        "headers": [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in headers.to_py()],
        "client": ("127.0.0.1", 0), "server": ("127.0.0.1", 80),
    }
    request_sent = False

    async def receive():
        nonlocal request_sent
        if not request_sent:
            request_sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        await asyncio.Future()          # the "client" never disconnects

    out = {"status": 500, "headers": [], "body": []}

    async def send(message):
        if message["type"] == "http.response.start":
            out["status"] = message["status"]
            out["headers"] = [[k.decode("latin-1"), v.decode("latin-1")] for k, v in message.get("headers", [])]
        elif message["type"] == "http.response.body":
            out["body"].append(message.get("body", b""))

    await app(scope, receive, send)
    data = b"".join(out["body"])
    array = Uint8Array.new(len(data))
    array.assign(data)
    return to_js({"status": out["status"], "headers": out["headers"], "body": array},
                 dict_converter=Object.fromEntries)

def close_db():
    engine.dispose()
`;

const progress = (step, detail) => postMessage({ type: "progress", step, detail });

let py;
let saving = Promise.resolve();
let dirty = false;

// Save /data to IndexedDB. Requests that land while a save runs are folded into one more.
function persist() {
    if (dirty) return saving;
    dirty = true;
    saving = saving.then(() => new Promise((resolve) => {
        dirty = false;
        py.FS.syncfs(false, (err) => {
            if (err) postMessage({ type: "save-error", error: String(err) });
            resolve();
        });
    }));
    return saving;
}

// Fetch relative to the site root. Downloads start before Python is up (see boot()).
const fetchSite = (path, options) => fetch(new URL(path, ROOT), options).then((response) => {
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return response;
});

async function boot() {
    const t0 = performance.now();
    progress("python");
    // Everything the site itself serves downloads while Pyodide does, not after it:
    // the manifest, the backend archive and the wheels (the build ships them, so PyPI is
    // never asked to resolve anything). no-cache = revalidate, so a new deploy is picked up.
    const manifestReady = fetchSite("py/manifest.json", { cache: "no-cache" }).then((r) => r.json());
    const archiveReady = manifestReady.then((m) => fetchSite(m.archive, { cache: "no-cache" }).then((r) => r.arrayBuffer()));
    const wheelsReady = manifestReady.then((m) => Promise.all(m.wheels.map(async (path) =>
        [path.split("/").pop(), await (await fetchSite(path)).arrayBuffer()])));   // versioned names: normal caching
    wheelsReady.catch(() => {});        // reported when awaited below
    archiveReady.catch(() => {});
    const current = manifestReady.then((m) => {
        if (m.build !== BUILD) postMessage({ type: "stale", build: BUILD, deployed: m.build });
        return m.build === BUILD;
    });
    py = await loadPyodide({ indexURL: PYODIDE_URL });
    if (!(await current)) throw new StaleWorker();

    progress("data");
    py.FS.mkdirTree("/data");
    py.FS.mount(py.FS.filesystems.IDBFS, {}, "/data");
    const manifest = await manifestReady;
    await Promise.all([
        new Promise((resolve, reject) => py.FS.syncfs(true, (err) => (err ? reject(err) : resolve()))),
        py.loadPackage(manifest.bundled),
    ]);

    progress("packages");
    const wheels = await wheelsReady;
    if (wheels.length) {
        py.FS.mkdirTree("/tmp/wheels");
        for (const [name, bytes] of wheels) py.FS.writeFile(`/tmp/wheels/${name}`, new Uint8Array(bytes));
        await py.pyimport("micropip").install(wheels.map(([name]) => `emfs:/tmp/wheels/${name}`));
    } else {
        await py.pyimport("micropip").install(manifest.packages);    // built with --no-wheels
    }

    progress("app");
    py.unpackArchive(await archiveReady, "zip", { extractDir: "/app" });
    // StaticFiles/Jinja2Templates in api.py want their folders to exist; the page itself
    // is served by GitHub Pages, not by the Python app.
    py.FS.mkdirTree("/app/frontend/static");
    py.FS.mkdirTree("/app/frontend/templates");
    await py.runPythonAsync(BOOT);
    await persist();                    // a first visit's empty database is saved right away
    postMessage({ type: "ready", ms: Math.round(performance.now() - t0) });
}

class StaleWorker extends Error {}

const ready = boot().catch((e) => {
    if (e instanceof StaleWorker) return new Promise(() => {});   // the page is reloading
    postMessage({ type: "fatal", error: String(e && e.message || e) });
    throw e;
});

const DB_FILE = "/data/budgeting.db";
const SQLITE_MAGIC = "SQLite format 3\0";

onmessage = async ({ data }) => {
    await ready;
    if (data.type === "request") {
        let reply;
        try {
            const res = await py.globals.get("handle")(data.method, data.path, data.query,
                                                         data.headers, data.body ?? undefined);   // undefined -> None
            reply = { status: res.status, headers: res.headers, body: res.body };
        } catch (e) {
            console.error(e);
            reply = { status: 500, headers: [["content-type", "application/json"]],
                      body: new TextEncoder().encode(JSON.stringify({ detail: "Something went wrong in the browser app." })) };
        }
        postMessage({ type: "response", id: data.id, ...reply }, [reply.body.buffer]);
        persist();
    } else if (data.type === "flush") {
        await persist();
        postMessage({ type: "flushed", id: data.id });
    } else if (data.type === "backup") {
        await persist();
        const bytes = py.FS.readFile(DB_FILE);
        postMessage({ type: "backup", id: data.id, bytes }, [bytes.buffer]);
    } else if (data.type === "restore") {
        const bytes = new Uint8Array(data.bytes);
        if (new TextDecoder().decode(bytes.slice(0, 16)) !== SQLITE_MAGIC) {
            postMessage({ type: "restored", id: data.id, ok: false });
            return;
        }
        py.globals.get("close_db")();
        py.FS.writeFile(DB_FILE, bytes);
        await persist();
        postMessage({ type: "restored", id: data.id, ok: true });   // the page reloads
    }
};
