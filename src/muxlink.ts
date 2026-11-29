import { ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Conexión persistente al mux de WezTerm a través de `wezterm cli proxy`.
 *
 * El proxy es un pipe transparente al socket del mux: permite enviar PDUs
 * (WriteToPane) sin lanzar un proceso por tecla y recibe las notificaciones
 * de cambios de render (ident 25) en lugar de sondear `get-text` en bucle.
 * El CLI sigue usándose para spawn/resize/snapshot; esta clase sustituye
 * únicamente el tráfico de alta frecuencia.
 */

const WRITE_TO_PANE = 9;
const RENDER_CHANGES = 25;
const COMPRESSED_MASK = 1n << 63n;

function lebEncode(value: bigint | number): Buffer {
  let n = BigInt(value);
  const out: number[] = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return Buffer.from(out);
}

interface LebResult {
  value: bigint;
  bytes: number;
}

function lebDecode(buf: Buffer, offset: number): LebResult | undefined {
  let value = 0n;
  let shift = 0n;
  let i = offset;
  while (i < buf.length) {
    const b = buf[i++];
    value |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value, bytes: i - offset };
    shift += 7n;
    if (shift > 70n) return undefined;
  }
  return undefined;
}

export class MuxLink {
  private proxy?: ChildProcess;
  private buffer = Buffer.alloc(0);
  private serial = 0;
  private configPath: string;
  private alive = false;
  private lastChange = 0;
  private changeTimer?: NodeJS.Timeout;
  private subscribers = new Set<() => void>();

  constructor(
    private readonly wezterm: string,
    private readonly socket: string,
    onRenderChange?: () => void
  ) {
    if (onRenderChange) this.subscribers.add(onRenderChange);
    this.configPath = path.join(
      os.tmpdir(),
      `mywezz-proxy-${process.pid}-${Date.now()}.lua`
    );
    // El proxy resuelve el destino desde config.unix_domains, no desde
    // WEZTERM_UNIX_SOCKET. Generamos una config mínima que apunta al socket
    // privado del mux headless de la extensión.
    const socketLiteral = this.socket.replace(/\]\]/g, "]] .. ']]' .. [[");
    fs.writeFileSync(
      this.configPath,
      `return {\n  unix_domains = {\n    { name = "mywezz", socket_path = [[${socketLiteral}]] },\n  },\n}\n`,
      "utf8"
    );

    // `WEZTERM_UNIX_SOCKET` gana a `unix_domains` en el cliente de WezTerm.
    // Si el host de extensiones lo heredó (GUI de WezTerm), el proxy se iba a
    // otro mux y escribía los PDU en un pane inexistente: Ctrl+C se perdía.
    // Forzamos el socket privado y limpiamos el pane heredado.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      WEZTERM_CONFIG_FILE: this.configPath,
      WEZTERM_UNIX_SOCKET: this.socket,
    };
    delete env.WEZTERM_PANE;
    this.proxy = spawn(
      this.wezterm,
      ["cli", "--prefer-mux", "--no-auto-start", "proxy"],
      { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
    );
    // `ready` debe significar "el proxy existe", no "ha llegado un frame".
    // Si solo se activaba al recibir stdout, un pane en reposo hacía que todo
    // el teclado cayera al fallback lento (un proceso por tecla).
    this.proxy.on("spawn", () => { this.alive = true; });
    this.proxy.on("error", () => { this.alive = false; });
    this.proxy.on("exit", () => { this.alive = false; });
    this.proxy.stdout?.on("data", (chunk: Buffer) => this.feed(chunk));
  }

  get ready(): boolean {
    return this.alive;
  }

  /** Envía bytes al pane por el socket del mux, sin spawn por tecla. */
  write(pane: number, data: string): boolean {
    if (!this.proxy || !this.alive) return false;
    const bytes = Buffer.from(data, "utf8");
    const payload = Buffer.concat([
      lebEncode(pane),
      lebEncode(bytes.length),
      bytes,
    ]);
    const serial = ++this.serial;
    const ident = lebEncode(WRITE_TO_PANE);
    const serialBytes = lebEncode(serial);
    const len = payload.length + ident.length + serialBytes.length;
    const frame = Buffer.concat([
      lebEncode(len),
      serialBytes,
      ident,
      payload,
    ]);
    this.proxy.stdin?.write(frame);
    return true;
  }

  dispose(): void {
    if (this.changeTimer) clearTimeout(this.changeTimer);
    if (this.proxy) {
      this.proxy.stdin?.end();
      this.proxy.kill();
      this.proxy = undefined;
    }
    this.alive = false;
    try { fs.unlinkSync(this.configPath); } catch { /* ya borrado */ }
  }

  private feed(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    // Un frame: leb(len) leb(serial) leb(ident) payload. El bit alto de len
    // indica zstd; no necesitamos descomprimir para detectar el ident.
    for (;;) {
      const lenPart = lebDecode(this.buffer, 0);
      if (!lenPart) break;
      const serialPart = lebDecode(this.buffer, lenPart.bytes);
      if (!serialPart) break;
      const identPart = lebDecode(this.buffer, lenPart.bytes + serialPart.bytes);
      if (!identPart) break;
      const header = lenPart.bytes + serialPart.bytes + identPart.bytes;
      const payloadLen = Number(lenPart.value & ~COMPRESSED_MASK) -
        (serialPart.bytes + identPart.bytes);
      if (payloadLen < 0 || this.buffer.length < header + payloadLen) break;
      const ident = Number(identPart.value);
      this.buffer = this.buffer.subarray(header + payloadLen);
      if (ident === RENDER_CHANGES) this.signalChange();
    }
    // Evita crecimiento ilimitado si llega un frame corrupto.
    if (this.buffer.length > 1024 * 1024) this.buffer = Buffer.alloc(0);
  }

  subscribe(onRenderChange: () => void): () => void {
    this.subscribers.add(onRenderChange);
    return () => this.subscribers.delete(onRenderChange);
  }

  private signalChange(): void {
    const now = Date.now();
    if (this.changeTimer) return;
    const wait = Math.max(0, 8 - (now - this.lastChange));
    this.changeTimer = setTimeout(() => {
      this.changeTimer = undefined;
      this.lastChange = Date.now();
      // Un mismo proxy alimenta varias terminales/Canvas: cada suscriptor
      // consulta su propio pane, no el del que recibió el evento.
      for (const callback of [...this.subscribers]) callback();
    }, wait);
  }
}

/** Un solo proceso `wezterm cli proxy` por socket, compartido por todas las
 *  terminales y Canvas. Antes cada pane abría el suyo: con varios panes
 *  abiertos se multiplicaban los procesos y las reconexiones. */
interface SharedEntry {
  link: MuxLink;
  refs: number;
}

const sharedBySocket = new Map<string, SharedEntry>();

export interface MuxLinkHandle {
  readonly ready: boolean;
  write(pane: number, data: string): boolean;
  dispose(): void;
}

export function acquireMuxLink(
  wezterm: string,
  socket: string,
  onRenderChange: () => void
): MuxLinkHandle {
  const key = socket.toLowerCase();
  let entry = sharedBySocket.get(key);
  if (!entry) {
    entry = { link: new MuxLink(wezterm, socket), refs: 0 };
    sharedBySocket.set(key, entry);
  }
  const shared = entry;
  shared.refs++;
  const unsubscribe = shared.link.subscribe(onRenderChange);
  let disposed = false;
  return {
    get ready(): boolean { return shared.link.ready; },
    write: (pane: number, data: string): boolean => shared.link.write(pane, data),
    dispose: (): void => {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      shared.refs--;
      if (shared.refs === 0 && sharedBySocket.get(key) === shared) {
        sharedBySocket.delete(key);
        shared.link.dispose();
      }
    },
  };
}
