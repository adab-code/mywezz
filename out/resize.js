"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.helperPaneIds = void 0;
exports.setResizeLogger = setResizeLogger;
exports.cliRaw = cliRaw;
exports.muxPaneSize = muxPaneSize;
exports.resizeMuxPane = resizeMuxPane;
exports.killSizeHelpers = killSizeHelpers;
const child_process_1 = require("child_process");
/** Panes auxiliares creados en la misma pestaña del mux para poder ajustar el
 *  tamaño del pane principal. Se excluyen de la vista de panes y del picker. */
exports.helperPaneIds = new Set();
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
        child.stderr?.on("data", () => undefined);
        child.on("error", finish);
        child.on("exit", finish);
    });
}
async function muxPaneSize(wezterm, socket, pane) {
    const out = await cliRaw(wezterm, socket, ["list"]);
    for (const line of out.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (Number(parts[2]) !== pane)
            continue;
        const size = (parts[4] ?? "").split("x");
        const cols = Number(size[0]);
        const rows = Number(size[1]);
        if (Number.isFinite(cols) && Number.isFinite(rows))
            return { cols, rows };
    }
    return undefined;
}
async function createHelper(wezterm, socket, pane, direction) {
    // `--cells 1` deja el pane principal casi a tamaño completo; el ajuste
    // posterior solo tiene que compensar celdas, no reconstruir el layout.
    const out = await cliRaw(wezterm, socket, [
        "split-pane",
        "--pane-id",
        String(pane),
        direction,
        "--cells",
        "1",
        "cmd.exe",
        "/c",
        "ping -t 127.0.0.1 >nul",
    ]);
    const id = Number(out.trim().split(/\r?\n/)[0]);
    if (!Number.isFinite(id))
        return undefined;
    exports.helperPaneIds.add(id);
    return id;
}
/** Ajusta el pane del mux a las dimensiones del panel de VS Code.
 *
 *  Este WezTerm no permite fijar cols/rows de un pane sin hermanos, así que se
 *  crean dos panes auxiliares de 1 celda (derecha y abajo) y se usa
 *  `adjust-pane-size` de forma iterativa, midiendo después de cada cambio. */
async function resizeMuxPane(wezterm, socket, pane, cols, rows, helpers) {
    const paneId = String(pane);
    if (!(await muxPaneSize(wezterm, socket, pane)))
        return;
    if (helpers.right === undefined) {
        helpers.right = await createHelper(wezterm, socket, pane, "--right");
    }
    if (helpers.bottom === undefined) {
        helpers.bottom = await createHelper(wezterm, socket, pane, "--bottom");
    }
    for (let attempt = 0; attempt < 4; attempt++) {
        const size = await muxPaneSize(wezterm, socket, pane);
        if (!size)
            return;
        const dc = cols - size.cols;
        const dr = rows - size.rows;
        if (dc === 0 && dr === 0)
            return;
        if (dc !== 0) {
            await cliRaw(wezterm, socket, [
                "adjust-pane-size", "--pane-id", paneId,
                dc > 0 ? "Right" : "Left", "--amount", String(Math.abs(dc)),
            ]);
        }
        if (dr !== 0) {
            await cliRaw(wezterm, socket, [
                "adjust-pane-size", "--pane-id", paneId,
                dr > 0 ? "Down" : "Up", "--amount", String(Math.abs(dr)),
            ]);
        }
    }
    const final = await muxPaneSize(wezterm, socket, pane);
    if (final && (final.cols !== cols || final.rows !== rows)) {
        warn(`size-${pane}`, `[resize] pane ${pane}: ${final.cols}x${final.rows} (solicitado ${cols}x${rows}; límite del mux)`);
    }
    else if (final) {
        lastWarning.delete(`size-${pane}`);
    }
}
async function killSizeHelpers(wezterm, socket, helpers) {
    for (const id of [helpers.bottom, helpers.right]) {
        if (id === undefined)
            continue;
        await cliRaw(wezterm, socket, ["kill-pane", "--pane-id", String(id)]);
        exports.helperPaneIds.delete(id);
    }
    helpers.right = undefined;
    helpers.bottom = undefined;
}
