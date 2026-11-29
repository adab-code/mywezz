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
exports.MouseBridge = void 0;
const child_process_1 = require("child_process");
const path = __importStar(require("path"));
/**
 * VS Code no reenvía los eventos de ratón al Pseudoterminal: ni movimientos,
 * ni clics. OpenCode activa `?1003h` (any-motion) y espera reportes SGR 1006
 * para resaltar su caja de texto. Este puente captura el ratón a nivel Windows
 * mientras VS Code está al frente, traduce la posición a celda de la rejilla
 * del pane y escribe el reporte directamente en el mux de WezTerm.
 */
class MouseBridge {
    child;
    rect;
    buffer = "";
    lastMoveAt = 0;
    press;
    click;
    disposed = false;
    refreshTimer;
    target;
    constructor(opts) {
        this.target = opts;
    }
    /** Varias terminales comparten un solo hook; el ratón se enruta a la última
     *  terminal abierta (la que tiene el foco). */
    setTarget(opts) {
        this.target = opts;
        this.press = undefined;
        this.click = undefined;
        this.refreshRect();
    }
    start() {
        if (this.child || this.disposed) {
            this.refreshRect();
            return;
        }
        const script = path.join(__dirname, "..", "scripts", "mouse-hook.ps1");
        this.child = (0, child_process_1.spawn)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        this.child.stdout?.on("data", (chunk) => this.onData(chunk.toString()));
        this.child.stderr?.on("data", (chunk) => {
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
        this.refreshTimer = setInterval(() => this.refreshRect(), 1500);
        this.refreshRect();
    }
    /** Recalcula el rectángulo del viewport terminal (se llama al abrir y al
     *  redimensionar; el panel puede moverse o cambiar de tamaño). */
    refreshRect() {
        if (this.disposed)
            return;
        const script = path.join(__dirname, "..", "scripts", "term-rect.ps1");
        const child = (0, child_process_1.spawn)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        let out = "";
        child.stdout?.on("data", (chunk) => (out += chunk.toString()));
        child.on("close", () => {
            const m = out.match(/RECT\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)/);
            if (!m)
                return;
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
    dispose() {
        this.disposed = true;
        this.press = undefined;
        this.click = undefined;
        if (this.refreshTimer)
            clearInterval(this.refreshTimer);
        this.refreshTimer = undefined;
        try {
            this.child?.kill();
        }
        catch {
            /* ignore */
        }
        this.child = undefined;
    }
    onData(text) {
        this.buffer += text;
        const lines = this.buffer.split(/\r?\n/);
        this.buffer = lines.pop() ?? "";
        for (const line of lines) {
            const parts = line.trim().split(/\s+/);
            if (parts.length < 3)
                continue;
            this.handle(parts[0], Number(parts[1]), Number(parts[2]), Number(parts[3] ?? 0));
        }
    }
    handle(kind, x, y, extra) {
        // La suelta se procesa siempre, aunque el cursor haya salido del viewport.
        if (kind === "UP" && this.press) {
            const p = this.press;
            this.press = undefined;
            if (p.moved) {
                // Arrastre: selección propia. Nada de reportes al TUI, que redibujaría
                // el cuadro y borraría el sombreado.
                this.target.onSelection({
                    start: { row: p.row, col: p.col },
                    end: this.dragEnd(p, x, y),
                });
                this.click = undefined;
                return;
            }
            // Clic simple: va a OpenCode. El 2.º y 3.º clic seleccionan palabra /
            // fila en el adaptador para que Ctrl+C copie de verdad.
            const now = Date.now();
            if (this.click && this.click.col === p.col && this.click.row === p.row &&
                now - this.click.at < 500) {
                this.click.count++;
            }
            else {
                this.click = { col: p.col, row: p.row, at: now, count: 1 };
            }
            this.click.at = now;
            // La barra superior de pestañas es del TUI: todos sus clics (incluso
            // doble/triple) se entregan a OpenCode. La selección propia se reserva
            // al contenido del cuadro de texto.
            if (p.row === 0) {
                this.target.onSelection(undefined);
                this.report(0, p.col + 1, p.row + 1);
                this.report(3, p.col + 1, p.row + 1);
            }
            else if (this.click.count === 1) {
                this.target.onSelection(undefined);
                this.report(0, p.col + 1, p.row + 1);
                this.report(3, p.col + 1, p.row + 1);
            }
            else {
                this.target.onSelection(this.target.clickSelection(p.col, p.row, this.click.count));
            }
            return;
        }
        const pane = this.target.getPane();
        const rect = this.rect;
        if (pane === undefined || !rect)
            return;
        if (x < rect.x || y < rect.y || x >= rect.x + rect.w || y >= rect.y + rect.h)
            return;
        const cell = this.cellAt(x, y);
        if (kind === "MOVE" && this.press) {
            const dx = Math.abs(x - this.press.x);
            const dy = Math.abs(y - this.press.y);
            if (dx > 4 || dy > 4) {
                this.press.moved = true;
                // Un arrastre casi horizontal no debe sombrear la fila de abajo.
                if (!this.press.axis)
                    this.press.axis = dx >= dy ? "h" : "v";
            }
            if (this.press.moved) {
                this.target.onSelection({
                    start: { row: this.press.row, col: this.press.col },
                    end: this.dragEnd(this.press, x, y),
                });
            }
            return;
        }
        if (kind === "DOWN") {
            this.press = { x, y, col: cell.col, row: cell.row, moved: false };
            return;
        }
        let code;
        switch (kind) {
            case "MOVE":
                // ?1003h: movimiento sin botón pulsado (35 = 32 + 3).
                code = 35;
                if (Date.now() - this.lastMoveAt < 25)
                    return;
                this.lastMoveAt = Date.now();
                break;
            case "WHEEL":
                code = extra < 0 ? 64 : 65;
                break;
            default:
                return;
        }
        this.report(code, cell.col + 1, cell.row + 1);
    }
    /** Fin del arrastre: bloquea el eje perpendicular para no sombrear filas
     *  vecinas cuando el ratón se desvía unos píxeles durante un arrastre
     *  horizontal (ni columnas vecinas en uno vertical). */
    dragEnd(press, x, y) {
        const cell = this.cellAt(x, y);
        if (press.axis === "h")
            return { row: press.row, col: cell.col };
        if (press.axis === "v")
            return { row: cell.row, col: press.col };
        return cell;
    }
    /** Celda (base 0) bajo un píxel físico, acotada a la rejilla del pane. */
    cellAt(x, y) {
        const rect = this.rect;
        const { cols, rows } = this.target.getGrid();
        const col = Math.max(0, Math.min(cols - 1, Math.floor((x - rect.x) / (rect.w / cols))));
        const row = Math.max(0, Math.min(rows - 1, Math.floor((y - rect.y) / (rect.h / rows))));
        return { row, col };
    }
    report(code, col, row) {
        this.target.send(`\x1b[<${code};${col};${row}M`);
    }
}
exports.MouseBridge = MouseBridge;
