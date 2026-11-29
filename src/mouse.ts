import { spawn, ChildProcess } from "child_process";
import * as path from "path";

export interface MouseBridgeOptions {
  getPane: () => number | undefined;
  getGrid: () => { cols: number; rows: number };
  send: (data: string) => void;
  log: (message: string) => void;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * VS Code no reenvía los eventos de ratón al Pseudoterminal: ni movimientos,
 * ni clics. OpenCode activa `?1003h` (any-motion) y espera reportes SGR 1006
 * para resaltar su caja de texto. Este puente captura el ratón a nivel Windows
 * mientras VS Code está al frente, traduce la posición a celda de la rejilla
 * del pane y escribe el reporte directamente en el mux de WezTerm.
 */
export class MouseBridge {
  private child?: ChildProcess;
  private rect?: Rect;
  private buffer = "";
  private lastMoveAt = 0;
  private disposed = false;
  private refreshTimer?: NodeJS.Timeout;
  private target: MouseBridgeOptions;

  constructor(opts: MouseBridgeOptions) {
    this.target = opts;
  }

  /** Varias terminales comparten un solo hook; el ratón se enruta a la última
   *  terminal abierta (la que tiene el foco). */
  setTarget(opts: MouseBridgeOptions): void {
    this.target = opts;
    this.refreshRect();
  }

  start(): void {
    if (this.child || this.disposed) {
      this.refreshRect();
      return;
    }
    const script = path.join(__dirname, "..", "scripts", "mouse-hook.ps1");
    this.child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
    );
    this.child.stdout?.on("data", (chunk: Buffer) => this.onData(chunk.toString()));
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.target.log(`stderr: ${chunk.toString().trim()}`);
    });
    this.child.on("error", (err) => this.target.log(`error: ${err.message}`));
    this.child.on("exit", (code) => {
      this.child = undefined;
      if (!this.disposed) {
        this.target.log(`hook salió con ${code}; reiniciando`);
        // Si el hook muere (recarga de VS Code, cierre del host), el ratón deja
        // de funcionar sin que nada lo delate: lo levantamos de nuevo.
        setTimeout(() => this.start(), 1000);
      }
    });
    // El panel puede moverse, redimensionarse o cambiar de tema sin que VS Code
    // avise al Pseudoterminal: recalcular de vez en cuando evita un rect viejo.
    this.refreshTimer = setInterval(() => this.refreshRect(), 5000);
    this.refreshRect();
  }

  /** Recalcula el rectángulo del viewport terminal (se llama al abrir y al
   *  redimensionar; el panel puede moverse o cambiar de tamaño). */
  refreshRect(): void {
    if (this.disposed) return;
    const script = path.join(__dirname, "..", "scripts", "term-rect.ps1");
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
    );
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.on("close", () => {
      const m = out.match(/RECT\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)/);
      if (!m) return;
      const rect = {
        x: Number(m[1]),
        y: Number(m[2]),
        w: Number(m[3]),
        h: Number(m[4]),
      };
      if (rect.w > 100 && rect.h > 40) {
        this.rect = rect;
        this.target.log(`viewport ${rect.x},${rect.y} ${rect.w}x${rect.h}`);
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
    try {
      this.child?.kill();
    } catch {
      /* ignore */
    }
    this.child = undefined;
  }

  private onData(text: string): void {
    this.buffer += text;
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      this.handle(parts[0], Number(parts[1]), Number(parts[2]), Number(parts[3] ?? 0));
    }
  }

  private handle(kind: string, x: number, y: number, extra: number): void {
    const pane = this.target.getPane();
    const rect = this.rect;
    if (pane === undefined || !rect) return;
    if (x < rect.x || y < rect.y || x >= rect.x + rect.w || y >= rect.y + rect.h) return;

    const { cols, rows } = this.target.getGrid();
    const cellW = rect.w / cols;
    const cellH = rect.h / rows;
    const col = Math.floor((x - rect.x) / cellW) + 1;
    const row = Math.floor((y - rect.y) / cellH) + 1;
    if (col < 1 || col > cols || row < 1 || row > rows) return;

    let code: number;
    switch (kind) {
      case "MOVE":
        // ?1003h: movimiento sin botón pulsado (35 = 32 + 3).
        code = 35;
        if (Date.now() - this.lastMoveAt < 25) return;
        this.lastMoveAt = Date.now();
        break;
      case "DOWN":
        code = 0;
        break;
      case "UP":
        code = 3;
        break;
      case "WHEEL":
        code = extra < 0 ? 64 : 65;
        break;
      default:
        return;
    }
    this.target.send(`\x1b[<${code};${col};${row}M`);
  }
}
