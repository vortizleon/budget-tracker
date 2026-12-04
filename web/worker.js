// Module Web Worker: runs the app's own Python statement parser in the browser (Pyodide = CPython
// compiled to WebAssembly). The PDF stays in this tab's memory: nothing is uploaded or stored.
//
// Pinned versions: Pyodide 314.0.8 (Python 3.14, MPL-2.0) from jsDelivr; pypdf matches
// requirements.txt (BSD-3-Clause), installed from PyPI by micropip.
const PYODIDE_URL = "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/";
const PYPDF = "pypdf==6.19.0";

import { loadPyodide } from "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs";

// Python glue: same routing as statements.import_any, minus the database.
const BRIDGE = `
import dataclasses, json
from datetime import date
from decimal import Decimal
import statement_parser as sp

def _default(o):
    if isinstance(o, Decimal):
        return str(o)
    if isinstance(o, date):
        return o.isoformat()
    raise TypeError(type(o).__name__)

def parse(js_bytes):
    pdf = bytes(js_bytes.to_py())
    try:
        text = sp.extract_text(pdf)
        if sp.looks_like_debit_account(text):
            kind, items = "debit", sp.parse_debit_pdf(pdf)
        else:
            kind, items = "credit", sp.parse_text(text)
        out = [dict(dataclasses.asdict(s), status=s.status) for s in items]
        return json.dumps({"ok": True, "kind": kind, "statements": out}, default=_default)
    except sp.StatementError as e:
        return json.dumps({"ok": False, "error": str(e)})
`;

const progress = (step) => postMessage({ type: "progress", step });

async function boot() {
    const t0 = performance.now();
    progress("python");
    const py = await loadPyodide({ indexURL: PYODIDE_URL });
    const tPython = performance.now();
    progress("packages");
    await py.loadPackage("micropip");
    await py.pyimport("micropip").install(PYPDF);
    const src = await (await fetch("../backend/statement_parser.py", { cache: "no-cache" })).text();
    py.FS.writeFile("/home/pyodide/statement_parser.py", src);
    py.runPython(BRIDGE);
    const tReady = performance.now();
    postMessage({
        type: "ready",
        timings: { python_ms: Math.round(tPython - t0), packages_ms: Math.round(tReady - tPython) },
    });
    return py;
}

const ready = boot().catch((e) => {
    postMessage({ type: "fatal", error: String(e) });
    throw e;
});

onmessage = async ({ data }) => {
    const py = await ready;
    const t0 = performance.now();
    let result;
    try {
        result = JSON.parse(py.globals.get("parse")(new Uint8Array(data.pdf)));
    } catch (e) {
        result = { ok: false, error: String(e) };
    }
    result.parse_ms = Math.round(performance.now() - t0);
    postMessage({ type: "result", id: data.id, name: data.name, result });
};
