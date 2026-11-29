// Comprueba que todas las terminales/Canvas comparten un solo proxy por
// socket, que todas reciben los eventos de render y que el proceso se cierra
// solo cuando se va el último suscriptor. No necesita WezTerm instalado.
import Module from "node:module";
import { EventEmitter } from "node:events";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const fail = (msg) => { console.error("LINK FAIL:", msg); process.exit(1); };
const children = [];
const spawnEnvs = [];
// Simula el entorno envenenado del host de extensiones: la GUI de WezTerm
// deja WEZTERM_UNIX_SOCKET apuntando a gui-sock-*, no a nuestro mux.
process.env.WEZTERM_UNIX_SOCKET = "C:\\Users\\test\\gui-sock-999";
process.env.WEZTERM_PANE = "7";

const origLoad = Module._load;
Module._load = function (request) {
  if (request === "child_process") {
    return {
      spawn: (_exe, _args, options) => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = { write() {}, end() {} };
        child.kill = () => { child.killed = true; };
        children.push(child);
        spawnEnvs.push(options?.env ?? {});
        process.nextTick(() => child.emit("spawn"));
        return child;
      },
    };
  }
  return origLoad.apply(this, arguments);
};

const { acquireMuxLink } = await import(pathToFileURL(path.join(root, "out", "muxlink.js")).href);
const socket = "C:\\Users\\test\\.local\\share\\wezterm\\mywezz.sock";
let a = 0, b = 0;
const h1 = acquireMuxLink("wezterm", socket, () => a++);
// Distinta capitalización: sigue siendo el mismo socket y el mismo proxy.
const h2 = acquireMuxLink("wezterm", socket.toUpperCase(), () => b++);
if (children.length !== 1) fail(`se abrieron ${children.length} proxies, debe ser 1`);
if (spawnEnvs[0].WEZTERM_UNIX_SOCKET !== socket) {
  fail(`el proxy hereda ${spawnEnvs[0].WEZTERM_UNIX_SOCKET} en vez del socket privado`);
}
if (spawnEnvs[0].WEZTERM_PANE !== undefined) fail("el proxy hereda WEZTERM_PANE");

// Un frame de GetPaneRenderChangesResponse (ident 25, payload vacío).
children[0].stdout.emit("data", Buffer.from([0x02, 0x01, 0x19]));
await new Promise((r) => setTimeout(r, 40));
if (a !== 1 || b !== 1) fail(`los suscriptores recibieron ${a}/${b} eventos, debe ser 1/1`);

h1.dispose();
if (children[0].killed) fail("el proxy se cerró aunque aún queda un suscriptor");
h2.dispose();
if (!children[0].killed) fail("el proxy no se cerró con el último suscriptor");

const h3 = acquireMuxLink("wezterm", socket, () => {});
if (children.length !== 2) fail("un socket nuevo no abrió un proxy nuevo");
h3.dispose();

console.log(JSON.stringify({ ok: true, proxies: children.length, renderEvents: [a, b] }));
process.exit(0);
