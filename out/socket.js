"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.resolveWezTermSocket = resolveWezTermSocket;
const mux_1 = require("./mux");
/**
 * Antes esta función buscaba el `gui-sock-<pid>` de la ventana de WezTerm del
 * usuario. Eso hacía que cerrar o redimensionar esa ventana rompiera el panel
 * de VS Code. Ahora devuelve siempre el socket del mux headless propiedad de la
 * extensión (`mywezz.sock`), creándolo si no está vivo.
 */
async function resolveWezTermSocket(wezterm) {
    const socket = await (0, mux_1.ensureMuxServer)(wezterm);
    if (process.env.WEZTERM_PANE_DEBUG) {
        console.error(`[wezterm socket] mux propio: ${socket}`);
    }
    return socket;
}
