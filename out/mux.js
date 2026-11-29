"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.muxSocket = muxSocket;
exports.ensureMuxServer = ensureMuxServer;
const child_process_1 = require("child_process");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const resize_1 = require("./resize");
/**
 * Mux propio de la extensión.
 *
 * La versión anterior enganchaba el panel al `gui-sock-<pid>` de la ventana
 * gráfica del usuario: cerrar esa ventana, o redimensionarla, rompía el panel
 * de VS Code. Aquí levantamos `wezterm-mux-server.exe` (que viene con el
 * instalador de WezTerm) como proceso separado, sin GUI y con socket propio.
 *
 * La rejilla se fija en 600x240 celdas. Con dos panes auxiliares de 1 celda es
 * posible ajustar el pane real a cualquier tamaño entre 1x1 y 598x238 mediante
 * `adjust-pane-size`, sin depender del tamaño de ninguna ventana ni de la fuente
 * configurada en `wezterm.lua`.
 */
const GRID_COLS = 600;
const GRID_ROWS = 240;
const SOCKET_NAME = "mywezz.sock";
const CONFIG_NAME = "mywezz-server.lua";
let cachedSocket;
let lastProbeAt = 0;
function weztermDir() {
    return path.join(process.env.USERPROFILE ?? "", ".local", "share", "wezterm");
}
/** Socket privado del mux de VS Code. Nunca es el `gui-sock-*` de la GUI. */
function muxSocket() {
    return path.join(weztermDir(), SOCKET_NAME);
}
function muxConfig() {
    return path.join(weztermDir(), CONFIG_NAME);
}
function userConfig() {
    return path.join(process.env.USERPROFILE ?? "", ".config", "wezterm", "wezterm.lua");
}
/** Cadena Lua literal que funciona con rutas de Windows (barras invertidas y
 *  acentos) sin escapar a mano. `[=[...]=]` admite cualquier contenido. */
function luaString(value) {
    let eq = "";
    while (value.includes(`]${eq}]`))
        eq += "=";
    return `[${eq}[${value}]${eq}]`;
}
function configSource(socket) {
    return [
        "-- Generado por WezTerm Pane for VS Code. No editar a mano.",
        `local ok, user = pcall(dofile, ${luaString(userConfig())})`,
        "local config",
        "if ok and user then",
        "  config = user",
        "else",
        "  local wezterm = require('wezterm')",
        "  config = wezterm.config_builder()",
        "  config.default_prog = { 'powershell.exe', '-NoLogo' }",
        "  config.term = 'xterm-256color'",
        "  config.set_environment_variables = { EDITOR = 'nvim', VISUAL = 'nvim', GIT_EDITOR = 'nvim' }",
        "end",
        `config.initial_cols = ${GRID_COLS}`,
        `config.initial_rows = ${GRID_ROWS}`,
        "config.unix_domains = {",
        `  { name = 'mywezz', socket_path = ${luaString(socket)} },`,
        "}",
        "return config",
        "",
    ].join("\n");
}
function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
/** `cli list` contra un socket concreto. Un archivo de socket huérfano no basta:
 *  solo responden los procesos que siguen escuchando. */
async function responds(wezterm, socket) {
    const out = await (0, resize_1.cliRaw)(wezterm, socket, ["list"]);
    return /^\s*\d+\s+\d+\s+\d+\s+\S+\s+\d+x\d+/m.test(out);
}
/** Arranca (si hace falta) el mux headless y devuelve su socket privado.
 *  El servidor se lanza con `--daemonize`, por lo que sobrevive al host de
 *  extensiones y no abre ninguna ventana: cerrar la GUI de WezTerm no afecta
 *  a los panes del panel TERMINAL de VS Code. */
async function ensureMuxServer(wezterm) {
    const socket = muxSocket();
    // Cada `cli list` es un proceso Windows nuevo (~150-300 ms). Con el mux ya
    // levantado basta una comprobación cada 5 s en vez de dos por llamada.
    if (cachedSocket === socket && Date.now() - lastProbeAt < 5000)
        return socket;
    lastProbeAt = Date.now();
    if (await responds(wezterm, socket)) {
        cachedSocket = socket;
        return socket;
    }
    const server = path.join(path.dirname(wezterm), "wezterm-mux-server.exe");
    if (!fs.existsSync(server)) {
        throw new Error(`Falta ${server}. Instala WezTerm con el instalador oficial.`);
    }
    fs.mkdirSync(weztermDir(), { recursive: true });
    fs.writeFileSync(muxConfig(), configSource(socket), "utf8");
    const child = (0, child_process_1.spawn)(server, ["--config-file", muxConfig(), "--daemonize"], {
        env: { ...process.env },
        detached: true,
        stdio: "ignore",
        windowsHide: true,
    });
    child.on("error", () => undefined);
    child.unref();
    for (let attempt = 0; attempt < 40; attempt++) {
        await delay(150);
        if (await responds(wezterm, socket)) {
            cachedSocket = socket;
            return socket;
        }
    }
    throw new Error("No se pudo iniciar el mux propio de WezTerm (mywezz.sock). " +
        "Revisa wezterm-mux-server.exe-log-* en ~/.local/share/wezterm.");
}
