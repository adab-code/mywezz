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
exports.resolveWezTermSocket = resolveWezTermSocket;
const child_process_1 = require("child_process");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
/** Socket por defecto donde WezTerm escucha cuando no hay variables de entorno. */
const DEFAULT_SOCKET = path.join(process.env.USERPROFILE ?? "", ".local", "share", "wezterm", "sock");
let cachedSocket;
function log(message) {
    if (process.env.WEZTERM_PANE_DEBUG) {
        console.error(`[wezterm socket] ${message}`);
    }
}
/** Comprueba un socket lanzando `cli list`. No basta con que el archivo
 *  exista: tras un reinicio puede quedar un `sock` huérfano de una sesión
 *  anterior al que nadie escucha. */
function probe(wezterm, socket, autoStart, timeoutMs = 2000) {
    return new Promise((resolve) => {
        const env = { ...process.env };
        if (socket)
            env.WEZTERM_UNIX_SOCKET = socket;
        else
            delete env.WEZTERM_UNIX_SOCKET;
        const args = [
            "cli",
            "--prefer-mux",
            ...(autoStart ? [] : ["--no-auto-start"]),
            "list",
        ];
        let child;
        try {
            child = (0, child_process_1.spawn)(wezterm, args, { env, stdio: ["ignore", "pipe", "pipe"] });
        }
        catch {
            resolve(false);
            return;
        }
        let done = false;
        let timer;
        const finish = (ok) => {
            if (done)
                return;
            done = true;
            if (timer)
                clearTimeout(timer);
            if (child.exitCode === null && !child.killed)
                child.kill();
            resolve(ok);
        };
        // Drenar las tuberías evita que la CLI se bloquee escribiendo en ellas.
        child.stdout?.on("data", () => undefined);
        child.stderr?.on("data", () => undefined);
        child.on("error", () => finish(false));
        child.on("exit", (code) => finish(code === 0));
        timer = setTimeout(() => finish(false), timeoutMs);
    });
}
function candidateSockets() {
    const out = [];
    const add = (socket) => {
        if (socket && !out.includes(socket))
            out.push(socket);
    };
    // Primero el que ya funcionó, para no repetir sondeos en cada comando.
    add(cachedSocket);
    // VS Code heredó probablemente el socket del GUI que lo lanzó.
    add(process.env.WEZTERM_UNIX_SOCKET);
    add(DEFAULT_SOCKET);
    const dir = path.dirname(DEFAULT_SOCKET);
    try {
        // No usar statSync: en Windows los archivos de socket dan EACCES. El
        // sufijo es el PID del GUI, así que ordenar por él equivale a ordenar
        // por antigüedad.
        fs.readdirSync(dir)
            .filter((name) => /^gui-sock-\d+$/.test(name))
            .sort((a, b) => Number(b.split("-").pop()) - Number(a.split("-").pop()))
            .forEach((name) => add(path.join(dir, name)));
    }
    catch {
        /* directorio todavía no creado */
    }
    return out;
}
/** Elige el primer socket que responde. Si ninguno responde, pide a la CLI
 *  que levante el mux por defecto; es lo que ocurre tras un arranque limpio
 *  cuando WezTerm no se ha abierto todavía. */
async function resolveWezTermSocket(wezterm) {
    const candidates = candidateSockets();
    log(`candidatos: ${candidates.map((s) => path.basename(s)).join(", ") || "(ninguno)"}`);
    for (const socket of candidates) {
        const ok = await probe(wezterm, socket, false);
        log(`${path.basename(socket)}: ${ok ? "responde" : "no responde"}`);
        if (ok) {
            cachedSocket = socket;
            return socket;
        }
    }
    if (await probe(wezterm, undefined, true, 6000)) {
        log("mux iniciado en el socket por defecto");
        cachedSocket = DEFAULT_SOCKET;
        return DEFAULT_SOCKET;
    }
    throw new Error("No hay ningún mux de WezTerm accesible. Abre WezTerm una vez y vuelve a intentarlo.");
}
