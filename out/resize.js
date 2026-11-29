"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.setResizeLogger = setResizeLogger;
exports.cliRaw = cliRaw;
exports.listPaneRows = listPaneRows;
exports.paneSize = paneSize;
exports.firstPaneSize = firstPaneSize;
exports.ensurePaneHelpers = ensurePaneHelpers;
exports.releasePaneHelpers = releasePaneHelpers;
exports.warnPaneSize = warnPaneSize;
const child_process_1 = require("child_process");
let log = () => undefined;
const lastWarning = new Map();
function setResizeLogger(fn) {
    log = fn;
}
function warn(key, message) {
    if (lastWarning.get(key) === message)
        return;
    lastWarning.set(key, message);
    log(message);
}
/** Ejecuta un subcomando de `wezterm cli` con tuberías. `spawnSync` puede
 *  colgarse en Windows con la CLI del mux, así que se usa spawn asíncrono. */
function cliRaw(wezterm, socket, args) {
    return new Promise((resolve) => {
        const env = { ...process.env, WEZTERM_UNIX_SOCKET: socket };
        const child = (0, child_process_1.spawn)(wezterm, ["cli", "--prefer-mux", "--no-auto-start", ...args], {
            env,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
        });
        let stdout = "";
        let done = false;
        const finish = () => {
            if (done)
                return;
            done = true;
            clearTimeout(timer);
            if (child.exitCode === null)
                child.kill();
            resolve(stdout);
        };
        const timer = setTimeout(finish, 5000);
        child.stdout?.on("data", (c) => { stdout += c.toString("utf8"); });
        child.stderr?.on("data", (c) => {
            if (process.env.WEZTERM_PANE_DEBUG) {
                console.error(`[wezterm cli] ${c.toString("utf8").trim()}`);
            }
        });
        child.on("error", finish);
        child.on("exit", finish);
    });
}
/** `cli list`: WINID TABID PANEID WORKSPACE SIZE TITLE CWD. */
async function listPaneRows(wezterm, socket) {
    const out = await cliRaw(wezterm, socket, ["list"]);
    const rows = [];
    for (const line of out.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 5)
            continue;
        const pane = Number(parts[2]);
        const tab = Number(parts[1]);
        const size = (parts[4] ?? "").split("x");
        const cols = Number(size[0]);
        const rowsCount = Number(size[1]);
        if ([pane, tab, cols, rowsCount].every((n) => Number.isFinite(n)) && cols > 0 && rowsCount > 0) {
            rows.push({ pane, tab, cols, rows: rowsCount });
        }
    }
    return rows;
}
/** Tamaño en celdas de un pane concreto del mux. */
async function paneSize(wezterm, socket, pane) {
    const row = (await listPaneRows(wezterm, socket)).find((r) => r.pane === pane);
    return row ? { cols: row.cols, rows: row.rows } : undefined;
}
/** Tamaño del primer pane del mux (se usa en las comprobaciones). */
async function firstPaneSize(wezterm, socket) {
    const row = (await listPaneRows(wezterm, socket))[0];
    return row ? { cols: row.cols, rows: row.rows } : undefined;
}
/** Panes auxiliares creados para que `adjust-pane-size` pueda fijar cols/rows.
 *  Sin hermanos, esta versión de WezTerm no puede cambiar el tamaño de un pane. */
const helperIds = new Map();
async function splitHelper(wezterm, socket, pane, side) {
    for (let attempt = 0; attempt < 3; attempt++) {
        const out = await cliRaw(wezterm, socket, [
            "split-pane",
            "--pane-id", String(pane),
            side,
            "--cells", "1",
            "--", "powershell.exe", "-NoLogo", "-NoExit",
        ]);
        const id = Number(out.trim().split(/\r?\n/)[0]);
        if (Number.isFinite(id) && id > 0)
            return id;
        // El bridge también está ajustando el pane justo después de `ready`;
        // esperamos para no competir con su `adjust-pane-size`.
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return undefined;
}
/** Garantiza que el pane tenga un hermano a la derecha y otro debajo. Los
 *  reutiliza si ya existen (p. ej. al enganchar tras recargar VS Code). */
/** Devuelve `true` si este llamador creó los auxiliares (y por tanto debe
 *  liberarlos al cerrar); `false` si ya existían y los está reutilizando. */
async function ensurePaneHelpers(wezterm, socket, pane) {
    const known = helperIds.get(pane);
    if (known) {
        const current = await listPaneRows(wezterm, socket);
        if (current.some((r) => r.pane === known.right) && current.some((r) => r.pane === known.bottom)) {
            return false;
        }
        helperIds.delete(pane); // un auxiliar murió: se crea de nuevo
    }
    const rows = await listPaneRows(wezterm, socket);
    const mine = rows.find((r) => r.pane === pane);
    if (!mine)
        throw new Error(`El pane #${pane} ya no existe en el mux`);
    const siblings = rows.filter((r) => r.tab === mine.tab && r.pane !== pane);
    let right = siblings.find((r) => r.cols <= 2)?.pane;
    let bottom = siblings.find((r) => r.rows <= 2)?.pane;
    if (right === undefined)
        right = await splitHelper(wezterm, socket, pane, "--right");
    if (bottom === undefined)
        bottom = await splitHelper(wezterm, socket, pane, "--bottom");
    if (right === undefined || bottom === undefined) {
        throw new Error(`No se pudieron crear los panes auxiliares del pane #${pane}`);
    }
    helperIds.set(pane, { right, bottom });
    return true;
}
/** Limpieza al cerrar el terminal de VS Code. */
async function releasePaneHelpers(wezterm, socket, pane) {
    const helpers = helperIds.get(pane);
    if (!helpers)
        return;
    helperIds.delete(pane);
    for (const id of [helpers.right, helpers.bottom]) {
        await cliRaw(wezterm, socket, ["kill-pane", "--pane-id", String(id)]);
    }
}
/** Diagnóstico: avisa una sola vez si el pane no alcanzó el tamaño pedido.
 *  El bridge (`Inbound::Resize`) es quien aplica `adjust-pane-size`. */
function warnPaneSize(cols, rows, actual) {
    if (actual.cols !== cols || actual.rows !== rows) {
        warn(`size-${cols}x${rows}`, `[resize] pane ${actual.cols}x${actual.rows} (panel ${cols}x${rows})`);
    }
}
