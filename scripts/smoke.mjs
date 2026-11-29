// Verificación rápida sin VS Code: config, JS compilado y sintaxis del webview.
import Module from "node:module";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const fail = (msg) => { console.error("SMOKE FAIL:", msg); process.exit(1); };

for (const f of ["out/extension.js", "out/webview.js", "out/config.js", "out/screen.js", "out/resize.js", "out/mux.js", "out/muxlink.js", "bridge/wezterm-bridge.exe", "wasm-pkg/wezterm_wasm_bg.wasm"]) {
  if (!fs.existsSync(path.join(root, f))) fail(`falta ${f}`);
}

const { readWezTermConfig } = await import(pathToFileURL(path.join(root, "out/config.js")).href);
const theme = readWezTermConfig();
if (theme.ansi.length !== 16 || !/^#[0-9a-f]{6}$/i.test(theme.background)) fail("paleta inválida en config.ts");

let panel;
const mockVscode = {
  ViewColumn: { Active: 1 },
  Uri: { file: (p) => ({ fsPath: p, toString: () => p }) },
  ThemeIcon: class {},
  TerminalProfile: class {},
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
  TreeItemCollapsibleState: { None: 0 },
  env: { clipboard: { writeText: async () => {}, readText: async () => "" }, openExternal: async () => {} },
  window: {
    workspaceFolders: [],
    createTreeView: () => ({ onDidChangeVisibility: () => ({}), dispose() {} }),
    registerTerminalProfileProvider: () => ({}),
    createWebviewPanel: () => {
      panel = {
        title: "",
        webview: {
          html: "", cspSource: "vscode-resource:",
          asWebviewUri: (u) => ({ toString: () => "http://localhost/" + path.basename(u.fsPath) }),
          postMessage: () => {}, onDidReceiveMessage: () => {},
        },
        onDidDispose: () => {},
      };
      return panel;
    },
  },
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === "vscode") return mockVscode;
  return origLoad.apply(this, arguments);
};
const { openCanvas } = await import(pathToFileURL(path.join(root, "out/webview.js")).href);
openCanvas({ extensionPath: root }, path.join(root, "bridge", "wezterm-bridge.exe"), "x", 30, theme);

const html = panel.webview.html;
for (const needle of ["const THEME = ", "searchbar", "clipboardRead", "modifierBits", "OSC 52", "wezterm_wasm.js"]) {
  if (!html.includes(needle)) fail(`HTML sin "${needle}"`);
}

const { ScreenDiff } = await import(pathToFileURL(path.join(root, "out", "screen.js")).href);
const screen = new ScreenDiff();
screen.resize(10, 2);
const frame1 = screen.render("\x1b[1;1H\x1b[31mHola\x1b[0m\r\n\x1b[2;1HMundo").patch;
const frame2 = screen.render("\x1b[1;1H\x1b[31mHola\x1b[0m\r\n\x1b[2;1HMundo!").patch;
if (!frame1.includes("\x1b[1;1H") || frame1.includes("\x1b[2J") || frame1.includes("\r\n")) fail("diff frame1 inválido");
if (frame2.includes("Hola") || !frame2.includes("!")) fail("diff no es incremental: " + JSON.stringify(frame2));
if (!frame2.includes("\x1b[2;6H")) fail("diff no posiciona la celda cambiada");

const resize = await import(pathToFileURL(path.join(root, "out", "resize.js")).href);
for (const name of ["cliRaw", "firstPaneSize", "listPaneRows", "paneSize", "ensurePaneHelpers", "releasePaneHelpers"]) {
  if (typeof resize[name] !== "function") fail(`resize.js sin ${name}`);
}
const muxlink = await import(pathToFileURL(path.join(root, "out", "muxlink.js")).href);
for (const name of ["MuxLink", "acquireMuxLink"]) {
  if (typeof muxlink[name] !== "function") fail(`muxlink.js sin ${name}`);
}
const linkSrc = fs.readFileSync(path.join(root, "src", "muxlink.ts"), "utf8");
for (const needle of ['"proxy"', "WRITE_TO_PANE", "RENDER_CHANGES", "WEZTERM_CONFIG_FILE", "unix_domains", 'this.proxy.on("spawn"', "sharedBySocket", "subscribe("]) {
  if (!linkSrc.includes(needle)) fail(`muxlink.ts sin "${needle}"`);
}
// `ready` no debe depender de recibir frames: un pane en reposo debe seguir
// usando el socket, no un proceso por tecla.
if (/this\.alive = true;[\s\S]{0,80}this\.buffer = Buffer\.concat/.test(linkSrc)) {
  fail("muxlink.ts marca ready al recibir datos en vez de al arrancar el proxy");
}
const mux = await import(pathToFileURL(path.join(root, "out", "mux.js")).href);
for (const name of ["ensureMuxServer", "muxSocket"]) {
  if (typeof mux[name] !== "function") fail(`mux.js sin ${name}`);
}
// El mux es propio y headless: nada que ver con la GUI del usuario. Se fija una
// rejilla grande y se usan dos panes auxiliares de 1 celda para ajustar tamaños.
const muxSrc = fs.readFileSync(path.join(root, "src", "mux.ts"), "utf8");
for (const needle of ["wezterm-mux-server.exe", "--daemonize", "config.unix_domains", "config.initial_cols", "config.initial_rows"]) {
  if (!muxSrc.includes(needle)) fail(`mux.ts sin "${needle}"`);
}
const resizeSrc = fs.readFileSync(path.join(root, "src", "resize.ts"), "utf8");
for (const needle of ['"split-pane"', '"--cells", "1"', '"--right"', '"--bottom"']) {
  if (!resizeSrc.includes(needle)) fail(`resize.ts sin "${needle}"`);
}
const extSrc = fs.readFileSync(path.join(root, "src", "extension.ts"), "utf8");
if (!extSrc.includes('t: "resize"')) fail("extension.ts no envía resize al bridge");
if (extSrc.includes("resizeMuxWindow")) fail("extension.ts aún depende del resize de ventana");
if (!extSrc.includes('env.WEZTERM_PANE = "0"')) fail("extension.ts no fija el pane de origen del mux headless");
if (!extSrc.includes("flushInput()") || !extSrc.includes("pendingInput")) {
  fail("extension.ts no agrupa el input (send-text por tecla)");
}
if (!extSrc.includes("acquireMuxLink") || !extSrc.includes("private snapshot()")) {
  fail("extension.ts no usa el enlace persistente compartido al mux");
}
if (!extSrc.includes("[input] fallback CLI")) {
  fail("extension.ts no registra cuándo cae al fallback CLI");
}
// OpenCode/nvim activan bracketed paste: sin --no-paste el texto tecleado
// llega como pegado y no se dibuja. Las teclas previas a `ready` se guardan.
for (const needle of ['"--no-paste"', "earlyInput", "startLinkRefresh", "\\u0000-\\u001f"]) {
  if (!extSrc.includes(needle)) fail(`extension.ts sin "${needle}"`);
}
const webviewSrc = fs.readFileSync(path.join(root, "src", "webview.ts"), "utf8");
if (!webviewSrc.includes('env.WEZTERM_PANE = "0"')) fail("webview.ts no fija el pane de origen del mux headless");
for (const needle of ['"--no-paste"', "earlyInput", "acquireMuxLink", "fallback CLI", "cellFromPoint", "selectionEnds", "const clamp ="]) {
  if (!webviewSrc.includes(needle)) fail(`webview.ts sin "${needle}"`);
}
if (webviewSrc.includes("new MuxLink(")) fail("webview.ts abre un proxy por Canvas en vez de compartirlo");
// El resaltado no puede desbordar hacia filas fuera de la selección.
for (const needle of ["if (y < a.y || y > b.y) return false;", "const clamp = (v, max)"]) {
  if (!webviewSrc.includes(needle)) fail(`webview.ts sin protección de selección: ${needle}`);
}
for (const needle of ["bufferSubData", "hashRow", "sendInput", "globalStateKey", "const forward = mouseSgr", "window.addEventListener('copy'", "hasSelection()", "gl.vertexAttribDivisor(loc, 1)", "gl.drawArraysInstanced("]) {
  if (!webviewSrc.includes(needle)) fail(`webview.ts sin ${needle}`);
}
if (webviewSrc.includes("if (mouseReport && !e.shiftKey)")) {
  fail("webview.ts sigue devolviendo el mousedown sin seleccionar cuando hay reporte de ratón");
}
if (webviewSrc.includes("t: 'copy'")) {
  fail("webview.ts envía t:'copy', pero la extensión solo escucha t:'clipboard'");
}
if (!webviewSrc.includes("case \"clipboard\"")) {
  fail("webview.ts no maneja el mensaje clipboard de la extensión");
}
if (!webviewSrc.includes("if (document.activeElement !== searchInput) input.focus()")) {
  fail("webview.ts no recupera el foco del teclado al entregar mensajes");
}
const muxLinkSrc = fs.readFileSync(path.join(root, "src", "muxlink.ts"), "utf8");
if (!muxLinkSrc.includes("WEZTERM_UNIX_SOCKET: this.socket") || !muxLinkSrc.includes("delete env.WEZTERM_PANE")) {
  fail("muxlink.ts no fija el socket privado del proxy (Ctrl+C se envía a otro mux)");
}
const serverSrc = fs.readFileSync(path.join(root, "src", "mux.ts"), "utf8");
if (!serverSrc.includes("Date.now() - lastProbeAt < 5000")) {
  fail("mux.ts repite `cli list` en cada arranque");
}
if (!extSrc.includes("Date.now() - this.lastSnapshotAt < 2000")) {
  fail("extension.ts puede lanzar get-text cada 30 ms con el pane en reposo");
}
if (!webviewSrc.includes("Date.now() - lastSnapshotAt < 2000")) {
  fail("webview.ts puede lanzar get-text cada 30 ms con el pane en reposo");
}
if (!html.includes('id="perf"')) fail("HTML sin HUD de rendimiento");

const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
if (!pkg.contributes.terminal?.profiles?.some((p) => p.id === "weztermPane.profile")) fail("sin perfil de terminal");
if (!pkg.contributes.viewsContainers?.activitybar?.some((v) => v.id === "weztermPane")) fail("sin contenedor en activity bar");
if (!pkg.contributes.views?.weztermPane?.some((v) => v.id === "weztermPane.panes")) fail("sin vista de panes");
const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)?.[1];
if (!script) fail("sin script en el webview");
const tmp = path.join(os.tmpdir(), `mywezz-webview-${process.pid}.js`);
fs.writeFileSync(tmp, script, "utf8");
const check = spawnSync(process.execPath, ["--check", tmp], { encoding: "utf8" });
fs.unlinkSync(tmp);
if (check.status !== 0) fail("sintaxis del webview: " + check.stderr);

console.log(JSON.stringify({ ok: true, theme: theme.fontFamily, htmlBytes: html.length }));
process.exit(0);
