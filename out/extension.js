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
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = __importStar(require("vscode"));
const child_process_1 = require("child_process");
const path = __importStar(require("path"));
const fs = __importStar(require("fs"));
const webview_1 = require("./webview");
let lastPane;
let outputChannel;
class WezTermPty {
    bridge;
    wezterm;
    command;
    attachPane;
    writeEmitter = new vscode.EventEmitter();
    closeEmitter = new vscode.EventEmitter();
    child;
    pane;
    dimensions;
    readBuffer = "";
    disposed = false;
    onDidWrite = this.writeEmitter.event;
    onDidClose = this.closeEmitter.event;
    constructor(bridge, wezterm, command, attachPane) {
        this.bridge = bridge;
        this.wezterm = wezterm;
        this.command = command;
        this.attachPane = attachPane;
    }
    open(initialDimensions) {
        this.dimensions = initialDimensions;
        const env = { ...process.env };
        env.WEZTERM_PANE_EXE = this.wezterm;
        env.WEZTERM_PANE_POLL_MS = String(vscode.workspace.getConfiguration("weztermPane").get("pollMs") ?? 30);
        // El bridge calcula el socket del mux desde USERPROFILE; un valor ajeno
        // heredado de VS Code le haría hablar con otra instancia.
        delete env.WEZTERM_UNIX_SOCKET;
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
    }
    close() {
        this.disposed = true;
        if (this.pane !== undefined) {
            this.send({ t: "kill", pane: this.pane });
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
        if (this.pane !== undefined) {
            this.send({ t: "resize", pane: this.pane, cols: dimensions.columns, rows: dimensions.rows });
        }
    }
    handleInput(data) {
        if (this.pane !== undefined) {
            this.send({ t: "input", pane: this.pane, data });
        }
    }
    send(msg) {
        this.child?.stdin?.write(JSON.stringify(msg) + "\n");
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
                    break;
                case "write": {
                    // get-text returns a full screen snapshot: clear, then paint.
                    // El CRLF final desplazaría la rejilla una fila; se descarta.
                    const text = evt.data
                        .replace(/\r?\n$/, "")
                        .split("\r\n")
                        .join("\n")
                        .replace(/\n/g, "\r\n");
                    this.writeEmitter.fire("\x1b[2J\x1b[H" + text);
                    break;
                }
                case "scrollback":
                    // Solo lo usa el Canvas; el pseudoterminal no lo solicita.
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
function openPane(ext, command, attachPane) {
    try {
        const cfg = vscode.workspace.getConfiguration("weztermPane");
        const pty = new WezTermPty(bridgePath(ext), cfg.get("weztermExe") ?? "C:\\Program Files\\WezTerm\\wezterm.exe", command, attachPane);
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
    ext.subscriptions.push(vscode.commands.registerCommand("weztermPane.new", () => {
        const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        openPane(ext, { cwd });
    }));
    ext.subscriptions.push(vscode.commands.registerCommand("weztermPane.canvas", () => {
        try {
            const cfg = vscode.workspace.getConfiguration("weztermPane");
            (0, webview_1.openCanvas)(ext, bridgePath(ext), cfg.get("weztermExe") ?? "C:\\Program Files\\WezTerm\\wezterm.exe", cfg.get("pollMs") ?? 30);
        }
        catch (err) {
            vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
        }
    }));
    ext.subscriptions.push(vscode.commands.registerCommand("weztermPane.attach", () => {
        if (lastPane === undefined) {
            vscode.window.showInformationMessage("No hay ningún pane de WezTerm creado todavía.");
            return;
        }
        openPane(ext, undefined, lastPane);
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
function deactivate() { }
