// Verificación rápida sin VS Code: config, JS compilado y sintaxis del webview.
import Module from "node:module";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const fail = (msg) => { console.error("SMOKE FAIL:", msg); process.exit(1); };

for (const f of ["out/extension.js", "out/webview.js", "out/config.js", "out/screen.js", "out/resize.js", "bridge/wezterm-bridge.exe", "wasm-pkg/wezterm_wasm_bg.wasm"]) {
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
const frame1 = screen.render("\x1b[1;1H\x1b[31mHola\x1b[0m\r\n\x1b[2;1HMundo");
const frame2 = screen.render("\x1b[1;1H\x1b[31mHola\x1b[0m\r\n\x1b[2;1HMundo!");
if (!frame1.includes("\x1b[1;1H") || frame1.includes("\x1b[2J") || frame1.includes("\r\n")) fail("diff frame1 inválido");
if (frame2.includes("Hola") || !frame2.includes("!")) fail("diff no es incremental: " + JSON.stringify(frame2));
if (!frame2.includes("\x1b[2;6H")) fail("diff no posiciona la celda cambiada");

const resize = await import(pathToFileURL(path.join(root, "out", "resize.js")).href);
for (const name of ["resizeMuxWindow", "firstPaneSize", "cliRaw", "setResizeLogger"]) {
  if (typeof resize[name] !== "function") fail(`resize.js sin ${name}`);
}
// El mux debe quedar visible (o get-text devuelve pantallas vacías) pero fuera
// de pantalla y sin activar (o taparía el panel de VS Code).
const resizeSrc = fs.readFileSync(path.join(root, "src", "resize.ts"), "utf8");
for (const needle of ["ShowWindow($h, 4)", "$x = -30000; $y = -30000"]) {
  if (!resizeSrc.includes(needle)) fail(`resize.ts sin "${needle}"`);
}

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
