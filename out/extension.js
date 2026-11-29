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
exports.listPanes = listPanes;
exports.listPaneCursor = listPaneCursor;
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = __importStar(require("vscode"));
const child_process_1 = require("child_process");
const path = __importStar(require("path"));
const fs = __importStar(require("fs"));
const webview_1 = require("./webview");
const config_1 = require("./config");
const socket_1 = require("./socket");
const screen_1 = require("./screen");
const resize_1 = require("./resize");
const muxlink_1 = require("./muxlink");
const mouse_1 = require("./mouse");
class PaneItem extends vscode.TreeItem {
    info;
    constructor(info) {
        super(`#${info.pane} ${info.title || "(sin título)"}`, vscode.TreeItemCollapsibleState.None);
        this.info = info;
        this.description = info.cwd;
        this.tooltip = `${info.title}\n${info.size}\n${info.cwd}`;
        this.iconPath = new vscode.ThemeIcon("terminal");
        this.contextValue = "pane";
    }
}
class PaneTreeProvider {
    emitter = new vscode.EventEmitter();
    onDidChangeTreeData = this.emitter.event;
    panes = [];
    socket;
    refresh() {
        this.emitter.fire(undefined);
    }
    async load() {
        try {
            const cfg = vscode.workspace.getConfiguration("weztermPane");
            const wezterm = cfg.get("weztermExe") ?? "C:\\Program Files\\WezTerm\\wezterm.exe";
            this.socket = await (0, socket_1.resolveWezTermSocket)(wezterm);
            this.panes = await listPanes(wezterm, this.socket);
        }
        catch (err) {
            this.panes = [];
            outputChannel.appendLine(`[panes] ${err instanceof Error ? err.message : String(err)}`);
        }
        this.refresh();
    }
    getTreeItem(element) {
        return element;
    }
    async getChildren() {
        if (!this.panes.length)
            await this.load();
        if (!this.panes.length) {
            outputChannel.appendLine("[panes] el mux no tiene panes; usa 'New' para crear uno");
        }
        return this.panes.map((p) => new PaneItem(p));
    }
    get parent() {
        return undefined;
    }
    dispose() {
        this.emitter.dispose();
    }
    async kill(item) {
        try {
            const cfg = vscode.workspace.getConfiguration("weztermPane");
            const wezterm = cfg.get("weztermExe") ?? "C:\\Program Files\\WezTerm\\wezterm.exe";
            const socket = this.socket ?? (await (0, socket_1.resolveWezTermSocket)(wezterm));
            await killPanes(wezterm, socket, [item.info.pane]);
            this.panes = this.panes.filter((p) => p.pane !== item.info.pane);
            this.refresh();
        }
        catch (err) {
            vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
        }
    }
}
let lastPane;
let outputChannel;
let sharedMouse;
let activePty;
/** Cierra panes del mux de uno en uno; secuencial para no saturar la CLI. */
async function killPanes(wezterm, socket, panes) {
    for (const pane of panes) {
        await new Promise((resolve, reject) => {
            const env = { ...process.env, WEZTERM_UNIX_SOCKET: socket, WEZTERM_PANE: "0" };
            const child = (0, child_process_1.spawn)(wezterm, ["cli", "--prefer-mux", "--no-auto-start", "kill-pane", String(pane)], { env, stdio: "ignore", windowsHide: true });
            const timer = setTimeout(() => child.kill(), 5000);
            child.on("error", (e) => { clearTimeout(timer); reject(e); });
            child.on("exit", (c) => {
                clearTimeout(timer);
                c === 0 ? resolve() : reject(new Error(`kill-pane ${pane}: ${c}`));
            });
        });
    }
}
class WezTermPty {
    bridge;
    wezterm;
    socket;
    command;
    attachPane;
    writeEmitter = new vscode.EventEmitter();
    closeEmitter = new vscode.EventEmitter();
    child;
    pane;
    dimensions;
    readBuffer = "";
    disposed = false;
    scrollbackDone = false;
    pendingWrite;
    pendingInput = "";
    earlyInput = "";
    inputTimer;
    scrollbackTimeout;
    perfSnapshots = 0;
    perfLastAt = 0;
    screen = new screen_1.ScreenDiff();
    selection;
    cursor;
    cursorPollAt = 0;
    cursorPollBusy = false;
    lastCursorSeq;
    lastCursorVisible;
    noticeTimer;
    resizeTimer;
    sizeChain = Promise.resolve();
    link;
    lastSnapshot = "";
    lastSnapshotAt = 0;
    snapshotPending = false;
    fallbackTimer;
    onDidWrite = this.writeEmitter.event;
    onDidClose = this.closeEmitter.event;
    constructor(bridge, wezterm, socket, command, attachPane) {
        this.bridge = bridge;
        this.wezterm = wezterm;
        this.socket = socket;
        this.command = command;
        this.attachPane = attachPane;
    }
    open(initialDimensions) {
        activePty = this;
        this.dimensions = initialDimensions;
        this.screen.resize(initialDimensions?.columns ?? 80, initialDimensions?.rows ?? 24);
        const env = { ...process.env };
        env.WEZTERM_PANE_EXE = this.wezterm;
        // El bridge queda como respaldo muy lento. El refresco real lo hacemos
        // desde el enlace persistente (sin spawn por frame) con un watchdog que
        // impide que el terminal nazca en blanco si el proxy tarda en arrancar.
        env.WEZTERM_PANE_POLL_MS = "60000";
        // Usamos el socket del mux propio, nunca el `gui-sock-*` de la GUI.
        env.WEZTERM_UNIX_SOCKET = this.socket;
        // En un mux headless no hay pane "enfocado". La CLI necesita una referencia
        // para crear la pestaña cuando el bridge no pasa un programa explícito; el
        // pane 0 del servidor es estable y siempre existe.
        env.WEZTERM_PANE = "0";
        // Abrimos el proxy antes que el bridge para que las primeras teclas ya
        // vayan por el socket, sin fase de fallback con bracketed paste. También
        // al enganchar: el fallback lanza un proceso por tecla y retrasa Ctrl+C.
        if (!this.link) {
            this.link = (0, muxlink_1.acquireMuxLink)(this.wezterm, this.socket, () => this.snapshot());
        }
        // VS Code no entrega eventos de ratón al Pseudoterminal. Inyectamos los
        // reportes SGR que OpenCode espera (?1003h) desde un hook compartido.
        const mouseTarget = {
            getPane: () => this.pane,
            getGrid: () => ({
                cols: this.dimensions?.columns ?? 80,
                rows: this.dimensions?.rows ?? 24,
            }),
            send: (data) => {
                const pane = this.pane;
                if (pane === undefined)
                    return;
                if (!this.link?.write(pane, data))
                    this.sendTextFallback(pane, data);
            },
            log: (message) => outputChannel.appendLine(`[mouse] ${message}`),
            clickSelection: (col, row, count) => this.screen.clickSelection(col, row, count),
            onSelection: (sel) => this.setSelection(sel),
        };
        if (!sharedMouse)
            sharedMouse = new mouse_1.MouseBridge(mouseTarget);
        else
            sharedMouse.setTarget(mouseTarget);
        sharedMouse.start();
        this.child = (0, child_process_1.spawn)(this.bridge, [], { env, stdio: ["pipe", "pipe", "pipe"] });
        this.child.stdout?.on("data", (chunk) => this.onBridgeData(chunk));
        this.child.stderr?.on("data", (chunk) => {
            outputChannel.append(`[bridge stderr] ${chunk.toString()}`);
        });
        this.child.on("error", (err) => {
            this.writeEmitter.fire(`\r\nWezTerm bridge failed: ${err.message}\r\n`);
            this.closeEmitter.fire(1);
        });
        this.child.on("exit", (code) => {
            if (!this.disposed) {
                this.writeEmitter.fire(`\r\n[WezTerm bridge exited: ${code}]\r\n`);
                this.closeEmitter.fire(code ?? 1);
            }
        });
        const cols = this.dimensions?.columns ?? 80;
        const rows = this.dimensions?.rows ?? 24;
        if (this.attachPane !== undefined) {
            this.send({ t: "attach", pane: this.attachPane, cols, rows });
        }
        else {
            this.send({
                t: "spawn",
                cwd: this.command?.cwd,
                cols,
                rows,
                shell: this.command?.shell,
                args: this.command?.args ?? [],
            });
        }
        // xterm.js debe quedarse en modo normal: necesita seleccionar texto con
        // arrastre. El ratón del TUI lo inyecta este puente directamente en el mux,
        // así que no hay que activar ?1003h/?1006h aquí. Si se activaran, arrastrar
        // sólo produciría el resaltado azul del TUI y Ctrl+C no copiaría nada.
        this.writeEmitter.fire("\x1b[?25h\x1b[?1000l\x1b[?1001l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1006l\x1b[?1015l");
    }
    close() {
        this.disposed = true;
        if (activePty === this) {
            activePty = undefined;
            void vscode.commands.executeCommand("setContext", "weztermPane.hasSelection", false);
        }
        if (this.fallbackTimer) {
            clearInterval(this.fallbackTimer);
            this.fallbackTimer = undefined;
        }
        sharedMouse?.setTarget({
            getPane: () => undefined,
            getGrid: () => ({ cols: 80, rows: 24 }),
            send: () => undefined,
            log: () => undefined,
            clickSelection: () => undefined,
            onSelection: () => undefined,
        });
        this.link?.dispose();
        this.link = undefined;
        if (this.resizeTimer) {
            clearTimeout(this.resizeTimer);
            this.resizeTimer = undefined;
        }
        if (this.scrollbackTimeout) {
            clearTimeout(this.scrollbackTimeout);
            this.scrollbackTimeout = undefined;
        }
        if (this.inputTimer) {
            clearTimeout(this.inputTimer);
            this.inputTimer = undefined;
        }
        if (this.noticeTimer) {
            clearTimeout(this.noticeTimer);
            this.noticeTimer = undefined;
        }
        this.pendingInput = "";
        this.earlyInput = "";
        if (this.pane !== undefined) {
            this.send({ t: "kill", pane: this.pane });
            void (0, resize_1.releasePaneHelpers)(this.wezterm, this.socket, this.pane).catch((err) => outputChannel.appendLine(`[helpers] ${String(err)}`));
        }
        try {
            this.child?.kill();
        }
        catch {
            /* ignore */
        }
    }
    setDimensions(dimensions) {
        this.dimensions = dimensions;
        this.screen.resize(dimensions.columns, dimensions.rows);
        sharedMouse?.refreshRect();
        this.queueResize();
    }
    /** El pane vive en el mux headless propio, con dos panes auxiliares de 1
     *  celda. El bridge aplica `adjust-pane-size` con esos hermanos, así que el
     *  tamaño es exacto y no depende de ninguna ventana ni de la fuente de la
     *  GUI. Debounce para no saturar la CLI mientras se arrastra el panel. */
    queueResize() {
        if (this.pane === undefined || !this.dimensions || this.disposed)
            return;
        if (this.resizeTimer)
            clearTimeout(this.resizeTimer);
        const cols = this.dimensions.columns;
        const rows = this.dimensions.rows;
        this.resizeTimer = setTimeout(() => {
            this.resizeTimer = undefined;
            const pane = this.pane;
            if (pane === undefined)
                return;
            this.sizeChain = this.sizeChain
                // El pane recién creado no tiene hermanos: sin ellos `adjust-pane-size`
                // no puede fijar cols/rows. Se crean una vez y se reutilizan. Si el
                // bridge está ajustando el pane, se reintenta antes de dar por fallido.
                .then(() => (0, resize_1.ensurePaneHelpers)(this.wezterm, this.socket, pane))
                .then(() => this.send({ t: "resize", pane, cols, rows }))
                .catch((err) => outputChannel.appendLine(`[resize] ${String(err)}`));
        }, 120);
    }
    handleInput(data) {
        // Respaldo: si el atajo de copia no se disparó (p. ej. xterm.js consume
        // Ctrl+C), el byte 0x03 se transforma en copia cuando hay selección propia.
        if (this.selection && data.includes("\x03")) {
            for (const ch of data) {
                if (ch !== "\x03")
                    this.handleInput(ch);
            }
            this.copySelection();
            return;
        }
        // VS Code puede entregar teclas antes de que el bridge anuncie `ready`.
        // Guardarlas evita perder lo primero que se escribe al abrir el perfil.
        if (this.pane === undefined) {
            this.earlyInput += data;
            return;
        }
        if (this.link?.ready && this.link.write(this.pane, data))
            return;
        // Fallback directo a la CLI: `--no-paste` es imprescindible para TUI como
        // OpenCode, que activa bracketed paste y dejaría de mostrar las teclas.
        // Cualquier control C0 va directo: agruparlo retrasa Ctrl+C/Ctrl+D y puede
        // invertir el orden respecto al texto que viene después.
        if (/[\u0000-\u001f\u007f]/.test(data)) {
            this.flushInput();
            // Los reportes de ratón llegan a decenas por segundo: deben ir por el
            // proxy compartido, no lanzando un `wezterm cli` por evento.
            this.sendRawInput(data);
            return;
        }
        this.pendingInput += data;
        if (!this.inputTimer)
            this.inputTimer = setTimeout(() => this.flushInput(), 8);
    }
    /** Envía bytes de control (ratón, respuestas a consultas) al pane. */
    sendRawInput(data) {
        if (this.pane === undefined) {
            this.earlyInput += data;
            return;
        }
        if (!(this.link?.ready && this.link.write(this.pane, data))) {
            this.sendTextFallback(this.pane, data);
        }
    }
    sendTextFallback(pane, data) {
        // Señal visible en el canal de salida: si esto aparece al teclear, el
        // proxy compartido está caído y estamos pagando un proceso por tecla.
        outputChannel?.appendLine(`[input] fallback CLI pane ${pane}: ${JSON.stringify(data).slice(0, 60)}`);
        const env = { ...process.env, WEZTERM_UNIX_SOCKET: this.socket, WEZTERM_PANE: "0" };
        const child = (0, child_process_1.spawn)(this.wezterm, ["cli", "--prefer-mux", "--no-auto-start", "send-text",
            "--pane-id", String(pane), "--no-paste", "--", data], { env, stdio: "ignore", windowsHide: true });
        child.on("error", () => undefined);
    }
    flushInput() {
        if (this.inputTimer) {
            clearTimeout(this.inputTimer);
            this.inputTimer = undefined;
        }
        if (this.pendingInput && this.pane !== undefined) {
            if (!(this.link?.ready && this.link.write(this.pane, this.pendingInput))) {
                this.sendTextFallback(this.pane, this.pendingInput);
            }
        }
        this.pendingInput = "";
    }
    /** Arranca el refresco por eventos cuando ya tenemos pane (y scrollback si
     *  estamos enganchados). El watchdog evita que el terminal nazca en blanco. */
    startLinkRefresh() {
        if (this.disposed || this.pane === undefined || this.fallbackTimer)
            return;
        if (this.attachPane !== undefined && !this.scrollbackDone)
            return;
        this.snapshot();
        const pollMs = Math.max(vscode.workspace.getConfiguration("weztermPane").get("pollMs") ?? 30, 30);
        this.fallbackTimer = setInterval(() => {
            if (this.disposed || this.pane === undefined)
                return;
            // Mientras el enlace esté vivo y haya pintado hace poco, no lanzamos
            // get-text. Si el proxy muere, esto recupera el refresco.
            // Con el proxy vivo, los cambios ya llegan por eventos. El watchdog solo
            // cubre un proxy muerto: 2 s evita un `get-text` (~500 ms de proceso)
            // cada 30 ms mientras el pane está en reposo.
            if (this.link?.ready && Date.now() - this.lastSnapshotAt < 2000)
                return;
            this.snapshot();
        }, pollMs);
    }
    /** Obtiene la pantalla bajo demanda cuando el mux notifica cambios. */
    snapshot() {
        if (this.pane === undefined || this.snapshotPending || this.disposed)
            return;
        this.snapshotPending = true;
        const pane = this.pane;
        // El caret puede moverse sin que cambie ningún carácter: hay que sondearlo
        // aunque la instantánea sea idéntica a la anterior.
        this.pollCursor(pane);
        const env = { ...process.env, WEZTERM_UNIX_SOCKET: this.socket, WEZTERM_PANE: "0" };
        const child = (0, child_process_1.spawn)(this.wezterm, ["cli", "--prefer-mux", "--no-auto-start", "get-text",
            "--pane-id", String(pane), "--escapes"], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        let out = Buffer.alloc(0);
        child.stdout?.on("data", (b) => { out = Buffer.concat([out, b]); });
        child.on("error", () => { this.snapshotPending = false; });
        child.on("close", () => {
            this.snapshotPending = false;
            // Aunque la pantalla no cambiase, el proceso terminó: contarlo como
            // "refresco reciente" evita que el watchdog vuelva a lanzarlo de inmediato.
            this.lastSnapshotAt = Date.now();
            const text = out.toString("utf8").replace(/[\r\n]+$/, "");
            if (text && text !== this.lastSnapshot) {
                this.lastSnapshot = text;
                this.emitSnapshot(text);
            }
        });
    }
    send(msg) {
        this.child?.stdin?.write(JSON.stringify(msg) + "\n");
    }
    /** WezTerm expone la posición real del caret en `cli list --format json`
     *  (`cursor_x`, `cursor_y`, `cursor_visibility`). `get-text` no la incluye,
     *  así que es la única forma de que xterm.js parpadee exactamente donde el
     *  TUI está escribiendo, dentro y fuera de OpenCode. */
    pollCursor(pane) {
        const now = Date.now();
        if (this.cursorPollBusy || now - this.cursorPollAt < 80 || this.disposed)
            return;
        this.cursorPollAt = now;
        this.cursorPollBusy = true;
        listPaneCursor(this.wezterm, this.socket, pane).then((pos) => {
            this.cursorPollBusy = false;
            if (this.disposed || !pos)
                return;
            const visible = pos.visibility !== "Hidden";
            if (visible !== this.lastCursorVisible) {
                this.writeEmitter.fire(visible ? "\x1b[?25h" : "\x1b[?25l");
                this.lastCursorVisible = visible;
            }
            // El parche diferencial guarda/restaura el cursor, así que este movimiento
            // sobrevive a los repintados y no pelea con las celdas dibujadas.
            const seq = `\x1b[${pos.y + 1};${pos.x + 1}H`;
            if (seq !== this.lastCursorSeq) {
                this.writeEmitter.fire(seq);
                this.lastCursorSeq = seq;
            }
            if (process.env.WEZTERM_PANE_DEBUG_CURSOR) {
                outputChannel.appendLine(`[caret] real=${pos.x},${pos.y} visible=${visible} seq=${JSON.stringify(seq)}`);
            }
        });
    }
    /** Repintado diferencial: el bridge entrega la pantalla completa, pero solo
     *  se escriben las celdas cambiadas. Nunca se borra la pantalla ni se envían
     *  saltos de línea, para no romper TUI de pantalla completa (OpenCode/nvim). */
    emitSnapshot(data) {
        const { patch, cursor } = this.screen.render(data);
        // El parche ya envuelve sus movimientos absolutos en `\x1b[s ... \x1b[u`,
        // así que xterm.js recupera la posición que el propio TUI le dio. No debemos
        // mover el caret nosotros: hacerlo lo saca del cuadro (y del prompt) y
        // rompe el parpadeo tanto en OpenCode como en un shell normal.
        if (patch)
            this.writeEmitter.fire(patch);
        if (cursor)
            this.cursor = cursor;
        if (process.env.WEZTERM_PANE_DEBUG_CURSOR) {
            outputChannel.appendLine(`[caret] patch=${patch.length} pos=${cursor ? `${cursor.row},${cursor.col}` : "-"} (no movido)`);
        }
        if (process.env.WEZTERM_PANE_PERF) {
            const now = Date.now();
            if (!this.perfLastAt)
                this.perfLastAt = now;
            this.perfSnapshots++;
            if (now - this.perfLastAt >= 5000) {
                outputChannel.appendLine(`[perf] ${(this.perfSnapshots * 1000 / (now - this.perfLastAt)).toFixed(1)} snapshots/s`);
                this.perfSnapshots = 0;
                this.perfLastAt = now;
            }
        }
    }
    /** Selección dibujada por el adaptador: funciona aunque xterm.js esté en
     *  modo ratón del TUI, porque el resaltado viaja en el propio stream ANSI. */
    setSelection(sel) {
        if (this.disposed)
            return;
        this.selection = sel;
        this.screen.setSelection(sel);
        void vscode.commands.executeCommand("setContext", "weztermPane.hasSelection", sel !== undefined);
        this.repaint();
    }
    /** Repinta con la selección actual sin pedir otra instantánea al mux. */
    repaint() {
        if (this.lastSnapshot)
            this.emitSnapshot(this.lastSnapshot);
    }
    /** Copia la selección propia al portapapeles. Devuelve false si no hay nada. */
    copySelection() {
        if (!this.selection)
            return false;
        const text = this.screen.textInRange(this.selection);
        this.setSelection(undefined);
        if (!text)
            return false;
        void vscode.env.clipboard.writeText(text);
        // Aviso visible durante 1,2 s, como el "copied" del TUI, sin tocar la
        // pantalla del pane: se dibuja en la primera fila del terminal de VS Code.
        const original = this.screen.cellAt(0, 0);
        this.writeEmitter.fire("\x1b[s\x1b[1;1H\x1b[38;2;166;227;161m Copiado \x1b[0m\x1b[u");
        if (this.noticeTimer)
            clearTimeout(this.noticeTimer);
        this.noticeTimer = setTimeout(() => {
            this.noticeTimer = undefined;
            // Restauramos la celda que ocupaba el aviso y luego repintamos el cursor.
            this.writeEmitter.fire(`\x1b[s\x1b[1;1H${original.sgr}${original.ch}\x1b[0m\x1b[u`);
            this.repaint();
        }, 1200);
        return true;
    }
    flushPendingWrite() {
        this.scrollbackDone = true;
        if (this.scrollbackTimeout) {
            clearTimeout(this.scrollbackTimeout);
            this.scrollbackTimeout = undefined;
        }
        if (this.pendingWrite !== undefined) {
            const data = this.pendingWrite;
            this.pendingWrite = undefined;
            this.emitSnapshot(data);
        }
        // Al enganchar, el historial ya se pintó: ahora sí podemos usar el enlace.
        this.startLinkRefresh();
    }
    onBridgeData(chunk) {
        this.readBuffer += chunk.toString("utf8");
        const lines = this.readBuffer.split("\n");
        this.readBuffer = lines.pop() ?? "";
        for (const line of lines) {
            if (!line.trim()) {
                continue;
            }
            let evt;
            try {
                evt = JSON.parse(line);
            }
            catch {
                outputChannel.appendLine(`[bridge bad json] ${line}`);
                continue;
            }
            switch (evt.t) {
                case "ready":
                    this.pane = evt.pane;
                    lastPane = evt.pane;
                    this.queueResize();
                    // El enlace ya puede existir desde open(); el watchdog se monta
                    // aquí, cuando por fin conocemos el pane, y una sola vez.
                    if (!this.link) {
                        this.link = (0, muxlink_1.acquireMuxLink)(this.wezterm, this.socket, () => this.snapshot());
                    }
                    this.startLinkRefresh();
                    if (this.earlyInput) {
                        const data = this.earlyInput;
                        this.earlyInput = "";
                        this.handleInput(data);
                    }
                    if (this.attachPane !== undefined && !this.scrollbackDone) {
                        // Al enganchar, pintamos primero la historia y luego la pantalla.
                        this.send({ t: "scrollback", pane: evt.pane, from: -20000, to: -1 });
                        this.scrollbackTimeout = setTimeout(() => this.flushPendingWrite(), 3000);
                    }
                    break;
                case "write":
                    if (this.attachPane !== undefined && !this.scrollbackDone) {
                        this.pendingWrite = evt.data;
                        break;
                    }
                    // Con el enlace vivo, el snapshot del bridge es redundante.
                    if (this.link?.ready && Date.now() - this.lastSnapshotAt < 250)
                        break;
                    this.emitSnapshot(evt.data);
                    break;
                case "scrollback":
                    if (this.attachPane !== undefined && !this.scrollbackDone) {
                        if (evt.data) {
                            const history = evt.data.split("\r\n").join("\n").replace(/\n/g, "\r\n");
                            this.writeEmitter.fire(history + "\r\n");
                        }
                        this.flushPendingWrite();
                    }
                    break;
                case "closed":
                    this.closeEmitter.fire(evt.code);
                    break;
                case "error":
                    this.writeEmitter.fire(`\r\n[WezTerm error] ${evt.message}\r\n`);
                    outputChannel.appendLine(evt.message);
                    break;
            }
        }
    }
}
function bridgePath(ext) {
    const configured = vscode.workspace
        .getConfiguration("weztermPane")
        .get("bridgeExe");
    if (configured) {
        return configured;
    }
    const bundled = path.join(ext.extensionPath, "bridge", "wezterm-bridge.exe");
    if (fs.existsSync(bundled)) {
        return bundled;
    }
    throw new Error("Falta bridge/wezterm-bridge.exe. Ejecuta el comando 'WezTerm Pane: Rebuild bridge'.");
}
/** `cli list`: WINID TABID PANEID WORKSPACE SIZE TITLE CWD. El título puede
 *  contener espacios, así que se toma todo lo que queda antes del CWD.
 *  Se usa spawn() con tuberías (no Command::output/spawnSync), que en Windows
 *  puede colgarse con `wezterm.exe cli`. */
function listPanes(wezterm, socket) {
    return new Promise((resolve) => {
        const env = { ...process.env };
        env.WEZTERM_UNIX_SOCKET = socket;
        const child = (0, child_process_1.spawn)(wezterm, ["cli", "--prefer-mux", "--no-auto-start", "list"], { env, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let done = false;
        const finish = (panes) => {
            if (done)
                return;
            done = true;
            clearTimeout(timer);
            if (child.exitCode === null)
                child.kill();
            resolve(panes);
        };
        const timer = setTimeout(() => finish([]), 10000);
        child.stdout?.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
        child.stderr?.on("data", (chunk) => outputChannel.append(`[wezterm cli] ${chunk.toString()}`));
        child.on("error", () => finish([]));
        child.on("exit", () => {
            const panes = stdout.split(/\r?\n/).slice(1).flatMap((line) => {
                const parts = line.trim().split(/\s+/);
                if (parts.length < 6)
                    return [];
                return [{
                        pane: Number(parts[2]),
                        size: parts[4],
                        title: parts.slice(5, -1).join(" "),
                        cwd: parts[parts.length - 1],
                    }];
            }).filter((p) => Number.isFinite(p.pane));
            finish(panes);
        });
    });
}
/** Posición del caret de un pane, leída del JSON de `cli list`. Coordenadas
 *  base 0 dentro del pane; `cursor_visibility` dice si debe parpadear o no. */
function listPaneCursor(wezterm, socket, pane) {
    return new Promise((resolve) => {
        const env = { ...process.env };
        env.WEZTERM_UNIX_SOCKET = socket;
        delete env.WEZTERM_PANE;
        const child = (0, child_process_1.spawn)(wezterm, ["cli", "--prefer-mux", "--no-auto-start", "list", "--format", "json"], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        let stdout = "";
        let done = false;
        const finish = (pos) => {
            if (done)
                return;
            done = true;
            clearTimeout(timer);
            if (child.exitCode === null)
                child.kill();
            resolve(pos);
        };
        const timer = setTimeout(() => finish(undefined), 5000);
        child.stdout?.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
        child.on("error", () => finish(undefined));
        child.on("exit", () => {
            try {
                const rows = JSON.parse(stdout);
                const row = rows.find((r) => r.pane_id === pane);
                if (row && Number.isFinite(row.cursor_x) && Number.isFinite(row.cursor_y)) {
                    finish({
                        x: row.cursor_x,
                        y: row.cursor_y,
                        visibility: row.cursor_visibility ?? "Visible",
                    });
                    return;
                }
            }
            catch { /* JSON todavía no disponible */ }
            finish(undefined);
        });
    });
}
async function openCanvasPane(ext, attachPane, socket) {
    try {
        const cfg = vscode.workspace.getConfiguration("weztermPane");
        const wezterm = cfg.get("weztermExe") ?? "C:\\Program Files\\WezTerm\\wezterm.exe";
        (0, webview_1.openCanvas)(ext, bridgePath(ext), wezterm, cfg.get("pollMs") ?? 30, (0, config_1.readWezTermConfig)(), attachPane, socket ?? (await (0, socket_1.resolveWezTermSocket)(wezterm)));
    }
    catch (err) {
        vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
    }
}
async function openPane(ext, command, attachPane) {
    try {
        const cfg = vscode.workspace.getConfiguration("weztermPane");
        const wezterm = cfg.get("weztermExe") ?? "C:\\Program Files\\WezTerm\\wezterm.exe";
        const pty = new WezTermPty(bridgePath(ext), wezterm, await (0, socket_1.resolveWezTermSocket)(wezterm), command, attachPane);
        const terminal = vscode.window.createTerminal({
            name: attachPane !== undefined ? `WezTerm #${attachPane}` : "WezTerm",
            pty,
            iconPath: new vscode.ThemeIcon("terminal"),
        });
        terminal.show();
    }
    catch (err) {
        vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
    }
}
function activate(ext) {
    outputChannel = vscode.window.createOutputChannel("WezTerm Pane");
    ext.subscriptions.push(outputChannel);
    ext.subscriptions.push(vscode.commands.registerCommand("weztermPane.copySelection", () => {
        activePty?.copySelection();
    }));
    void vscode.commands.executeCommand("setContext", "weztermPane.hasSelection", false);
    // xterm.js sólo publica `xterm-screen` en el árbol de UI Automation cuando
    // Chromium trabaja en modo accesibilidad. Ese elemento es la fuente exacta
    // del rectángulo del viewport (en píxeles físicos) que usa el puente de
    // ratón; sin él habría que adivinar el área del panel por colores.
    const editorCfg = vscode.workspace.getConfiguration("editor");
    if (editorCfg.get("accessibilitySupport") !== "on") {
        editorCfg.update("accessibilitySupport", "on", vscode.ConfigurationTarget.Global)
            .then(undefined, () => undefined);
    }
    const tree = new PaneTreeProvider();
    const view = vscode.window.createTreeView("weztermPane.panes", { treeDataProvider: tree, showCollapseAll: false });
    ext.subscriptions.push(view, tree);
    ext.subscriptions.push(vscode.window.registerTerminalProfileProvider("weztermPane.profile", {
        provideTerminalProfile: async () => {
            const cfg = vscode.workspace.getConfiguration("weztermPane");
            const wezterm = cfg.get("weztermExe") ?? "C:\\Program Files\\WezTerm\\wezterm.exe";
            const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
            const pty = new WezTermPty(bridgePath(ext), wezterm, await (0, socket_1.resolveWezTermSocket)(wezterm), { cwd });
            return new vscode.TerminalProfile({
                name: "WezTerm (mux)",
                pty,
                iconPath: new vscode.ThemeIcon("terminal"),
            });
        },
    }));
    ext.subscriptions.push(vscode.commands.registerCommand("weztermPane.refresh", () => tree.load()));
    ext.subscriptions.push(vscode.commands.registerCommand("weztermPane.cleanup", async () => {
        try {
            const cfg = vscode.workspace.getConfiguration("weztermPane");
            const wezterm = cfg.get("weztermExe") ?? "C:\\Program Files\\WezTerm\\wezterm.exe";
            const socket = await (0, socket_1.resolveWezTermSocket)(wezterm);
            // El pane 0 sostiene el mux headless: nunca se ofrece para cerrar.
            const panes = (await listPanes(wezterm, socket)).filter((p) => p.pane !== 0);
            if (!panes.length) {
                vscode.window.showInformationMessage("No hay panes que limpiar.");
                return;
            }
            const chosen = await vscode.window.showQuickPick(panes.map((p) => ({
                label: `#${p.pane} ${p.title || "(sin título)"}`,
                description: `${p.size} · ${p.cwd}`,
                pane: p.pane,
            })), { canPickMany: true, placeHolder: "Selecciona los panes a cerrar" });
            if (!chosen?.length)
                return;
            await killPanes(wezterm, socket, chosen.map((c) => c.pane));
            await tree.load();
            vscode.window.showInformationMessage(`Cerrados ${chosen.length} pane(s).`);
        }
        catch (err) {
            vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
        }
    }));
    ext.subscriptions.push(vscode.commands.registerCommand("weztermPane.openTerminal", async (item) => {
        await openPane(ext, undefined, item.info.pane);
    }));
    ext.subscriptions.push(vscode.commands.registerCommand("weztermPane.openCanvasTree", async (item) => {
        await openCanvasPane(ext, item.info.pane);
    }));
    ext.subscriptions.push(vscode.commands.registerCommand("weztermPane.killPane", (item) => tree.kill(item)));
    view.onDidChangeVisibility((e) => { if (e.visible)
        void tree.load(); });
    ext.subscriptions.push(vscode.commands.registerCommand("weztermPane.new", async () => {
        const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        await openPane(ext, { cwd });
        await tree.load();
    }));
    ext.subscriptions.push(vscode.commands.registerCommand("weztermPane.canvas", () => openCanvasPane(ext)));
    ext.subscriptions.push(vscode.commands.registerCommand("weztermPane.canvasAttach", async () => {
        try {
            const cfg = vscode.workspace.getConfiguration("weztermPane");
            const wezterm = cfg.get("weztermExe") ?? "C:\\Program Files\\WezTerm\\wezterm.exe";
            const socket = await (0, socket_1.resolveWezTermSocket)(wezterm);
            const panes = await listPanes(wezterm, socket);
            if (!panes.length) {
                vscode.window.showInformationMessage("No hay panes de WezTerm a los que enganchar.");
                return;
            }
            const items = panes.map((p) => ({
                label: `Pane #${p.pane}`,
                description: `${p.title} · ${p.size}`,
                detail: p.cwd,
                pane: p.pane,
            }));
            const chosen = await vscode.window.showQuickPick(items, {
                placeHolder: "Elige el pane de WezTerm para el Canvas",
            });
            if (chosen)
                await openCanvasPane(ext, chosen.pane, socket);
        }
        catch (err) {
            vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
        }
    }));
    ext.subscriptions.push(vscode.commands.registerCommand("weztermPane.attach", async () => {
        if (lastPane === undefined) {
            vscode.window.showInformationMessage("No hay ningún pane de WezTerm creado todavía.");
            return;
        }
        await openPane(ext, undefined, lastPane);
    }));
    ext.subscriptions.push(vscode.commands.registerCommand("weztermPane.rebuildBridge", async () => {
        try {
            await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Compilando bridge de WezTerm…" }, () => new Promise((resolve, reject) => {
                const proc = (0, child_process_1.spawn)("cargo", [
                    "build",
                    "--release",
                    "--manifest-path",
                    path.join(ext.extensionPath, "bridge", "Cargo.toml"),
                ], { shell: true });
                proc.on("exit", (code) => code === 0
                    ? resolve()
                    : reject(new Error(`cargo terminó con código ${code}`)));
            }));
            const src = path.join(ext.extensionPath, "bridge", "target", "release", "wezterm-bridge.exe");
            const dst = path.join(ext.extensionPath, "bridge", "wezterm-bridge.exe");
            fs.copyFileSync(src, dst);
            vscode.window.showInformationMessage("Bridge de WezTerm compilado e instalado.");
        }
        catch (err) {
            vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
        }
    }));
}
function deactivate() {
    sharedMouse?.dispose();
    sharedMouse = undefined;
}
