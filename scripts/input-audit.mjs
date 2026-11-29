// Auditoría real de teclado contra el mux headless. Comprueba que cada tecla
// llega byte a byte por el enlace persistente (PDU) y por el fallback CLI.
// Requiere WezTerm instalado; se ejecuta con `npm run test:input`.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const { ensureMuxServer } = await import(pathToFileURL(path.join(root, "out", "mux.js")).href);
const { MuxLink } = await import(pathToFileURL(path.join(root, "out", "muxlink.js")).href);

const exe = "C:\\Program Files\\WezTerm\\wezterm.exe";
const socket = await ensureMuxServer(exe);
const env = { ...process.env, WEZTERM_UNIX_SOCKET: socket, WEZTERM_PANE: "0" };
const cli = (args) => spawnSync(exe, ["cli", "--prefer-mux", "--no-auto-start", ...args], { env, encoding: "utf8" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (pane) => cli(["get-text", "--pane-id", String(pane), "--escapes"]).stdout;
const lastHex = (pane) => {
  const lines = text(pane).split(/\r?\n/).filter((l) => l.startsWith("HEX:"));
  return lines.length ? lines.at(-1).slice(4) : "(sin datos)";
};

const CASES = [
  ["Ctrl+C", "\u0003", "03"],
  ["Ctrl+D", "\u0004", "04"],
  ["Ctrl+X (cortar)", "\u0018", "18"],
  ["Ctrl+Z", "\u001a", "1A"],
  ["ESC", "\u001b", "1B"],
  ["Enter", "\r", "0D"],
  ["Tab", "\t", "09"],
  ["Backspace", "\u007f", "7F"],
  ["Flecha arriba", "\u001b[A", "1B5B41"],
  ["Flecha izquierda", "\u001b[D", "1B5B44"],
  ["Shift+Tab", "\u001b[Z", "1B5B5A"],
  ["Ctrl+Flecha izq", "\u001b[1;5D", "1B5B313B3544"],
  ["Texto", "abc", "616263"],
];

const pane = Number(
  cli(["spawn", "--", process.execPath, path.join(root, "scripts", "raw-echo.mjs")])
    .stdout.trim().split(/\r?\n/)[0]
);
const link = new MuxLink(exe, socket, () => {});
let failures = 0;
try {
  await sleep(1200);
  if (!text(pane).includes("RAW-READY")) throw new Error("raw-echo no arrancó");
  console.log("proxy listo =", link.ready, "| pane =", pane);

  for (const [name, data, expected] of CASES) {
    const row = { caso: name, esperado: expected };
    link.write(pane, data);
    await sleep(180);
    row.pdu = lastHex(pane);
    cli(["send-text", "--pane-id", String(pane), "--no-paste", "--", data]);
    await sleep(220);
    row.noPaste = lastHex(pane);
    if (row.pdu !== expected || row.noPaste !== expected) {
      failures++;
      console.error("FALLO", JSON.stringify(row));
    }
  }
  console.log(`${CASES.length - failures}/${CASES.length} casos OK (PDU y --no-paste)`);
} finally {
  cli(["kill-pane", "--pane-id", String(pane)]);
  link.dispose();
}
process.exit(failures ? 1 : 0);
