import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { cliRaw } from "./resize";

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

let cachedSocket: string | undefined;
let lastProbeAt = 0;

function weztermDir(): string {
  return path.join(process.env.USERPROFILE ?? "", ".local", "share", "wezterm");
}

/** Socket privado del mux de VS Code. Nunca es el `gui-sock-*` de la GUI. */
export function muxSocket(): string {
  return path.join(weztermDir(), SOCKET_NAME);
}

function muxConfig(): string {
  return path.join(weztermDir(), CONFIG_NAME);
}

function userConfig(): string {
  return path.join(process.env.USERPROFILE ?? "", ".config", "wezterm", "wezterm.lua");
}

/** Cadena Lua literal que funciona con rutas de Windows (barras invertidas y
 *  acentos) sin escapar a mano. `[=[...]=]` admite cualquier contenido. */
function luaString(value: string): string {
  let eq = "";
  while (value.includes(`]${eq}]`)) eq += "=";
  return `[${eq}[${value}]${eq}]`;
}

function configSource(socket: string): string {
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `cli list` contra un socket concreto. Un archivo de socket huérfano no basta:
 *  solo responden los procesos que siguen escuchando. */
async function responds(wezterm: string, socket: string): Promise<boolean> {
  const out = await cliRaw(wezterm, socket, ["list"]);
  return /^\s*\d+\s+\d+\s+\d+\s+\S+\s+\d+x\d+/m.test(out);
}

/** Arranca (si hace falta) el mux headless y devuelve su socket privado.
 *  El servidor se lanza con `--daemonize`, por lo que sobrevive al host de
 *  extensiones y no abre ninguna ventana: cerrar la GUI de WezTerm no afecta
 *  a los panes del panel TERMINAL de VS Code. */
export async function ensureMuxServer(wezterm: string): Promise<string> {
  const socket = muxSocket();
  // Cada `cli list` es un proceso Windows nuevo (~150-300 ms). Con el mux ya
  // levantado basta una comprobación cada 5 s en vez de dos por llamada.
  if (cachedSocket === socket && Date.now() - lastProbeAt < 5000) return socket;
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

  const child = spawn(server, ["--config-file", muxConfig(), "--daemonize"], {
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
  throw new Error(
    "No se pudo iniciar el mux propio de WezTerm (mywezz.sock). " +
    "Revisa wezterm-mux-server.exe-log-* en ~/.local/share/wezterm."
  );
}
