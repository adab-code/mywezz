import * as vscode from "vscode";
import { ChildProcess, spawn } from "child_process";
import * as path from "path";
import * as fs from "fs";
import { openCanvas } from "./webview";

type BridgeEvent =
  | { t: "ready"; pane: number }
  | { t: "write"; pane: number; data: string }
  | { t: "scrollback"; pane: number; data: string }
  | { t: "closed"; pane: number; code: number }
  | { t: "error"; message: string };

let lastPane: number | undefined;
let outputChannel: vscode.OutputChannel;

class WezTermPty implements vscode.Pseudoterminal {
  private writeEmitter = new vscode.EventEmitter<string>();
  private closeEmitter = new vscode.EventEmitter<number | undefined>();
  private child: ChildProcess | undefined;
  private pane: number | undefined;
  private dimensions: vscode.TerminalDimensions | undefined;
  private readBuffer = "";
  private disposed = false;

  onDidWrite = this.writeEmitter.event;
  onDidClose = this.closeEmitter.event;

  constructor(
    private bridge: string,
    private wezterm: string,
    private command: { cwd?: string; shell?: string; args?: string[] } | undefined,
    private attachPane?: number
  ) {}

  open(initialDimensions: vscode.TerminalDimensions | undefined): void {
    this.dimensions = initialDimensions;
    const env = { ...process.env };
    env.WEZTERM_PANE_EXE = this.wezterm;
    env.WEZTERM_PANE_POLL_MS = String(
      vscode.workspace.getConfiguration("weztermPane").get<number>("pollMs") ?? 30
    );
    // El bridge calcula el socket del mux desde USERPROFILE; un valor ajeno
    // heredado de VS Code le haría hablar con otra instancia.
    delete env.WEZTERM_UNIX_SOCKET;

    this.child = spawn(this.bridge, [], { env, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout?.on("data", (chunk: Buffer) => this.onBridgeData(chunk));
    this.child.stderr?.on("data", (chunk: Buffer) => {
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
    } else {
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

  close(): void {
    this.disposed = true;
    if (this.pane !== undefined) {
      this.send({ t: "kill", pane: this.pane });
    }
    try {
      this.child?.kill();
    } catch {
      /* ignore */
    }
  }

  setDimensions(dimensions: vscode.TerminalDimensions): void {
    this.dimensions = dimensions;
    if (this.pane !== undefined) {
      this.send({ t: "resize", pane: this.pane, cols: dimensions.columns, rows: dimensions.rows });
    }
  }

  handleInput(data: string): void {
    if (this.pane !== undefined) {
      this.send({ t: "input", pane: this.pane, data });
    }
  }

  private send(msg: unknown): void {
    this.child?.stdin?.write(JSON.stringify(msg) + "\n");
  }

  private onBridgeData(chunk: Buffer): void {
    this.readBuffer += chunk.toString("utf8");
    const lines = this.readBuffer.split("\n");
    this.readBuffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      let evt: BridgeEvent;
      try {
        evt = JSON.parse(line) as BridgeEvent;
      } catch {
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

function bridgePath(ext: vscode.ExtensionContext): string {
  const configured = vscode.workspace
    .getConfiguration("weztermPane")
    .get<string>("bridgeExe");
  if (configured) {
    return configured;
  }
  const bundled = path.join(ext.extensionPath, "bridge", "wezterm-bridge.exe");
  if (fs.existsSync(bundled)) {
    return bundled;
  }
  throw new Error(
    "Falta bridge/wezterm-bridge.exe. Ejecuta el comando 'WezTerm Pane: Rebuild bridge'."
  );
}

function openPane(
  ext: vscode.ExtensionContext,
  command?: { cwd?: string; shell?: string; args?: string[] },
  attachPane?: number
): void {
  try {
    const cfg = vscode.workspace.getConfiguration("weztermPane");
    const pty = new WezTermPty(
      bridgePath(ext),
      cfg.get<string>("weztermExe") ?? "C:\\Program Files\\WezTerm\\wezterm.exe",
      command,
      attachPane
    );
    const terminal = vscode.window.createTerminal({
      name: attachPane !== undefined ? `WezTerm #${attachPane}` : "WezTerm",
      pty,
      iconPath: new vscode.ThemeIcon("terminal"),
    });
    terminal.show();
  } catch (err) {
    vscode.window.showErrorMessage(
      err instanceof Error ? err.message : String(err)
    );
  }
}

export function activate(ext: vscode.ExtensionContext): void {
  outputChannel = vscode.window.createOutputChannel("WezTerm Pane");
  ext.subscriptions.push(outputChannel);

  ext.subscriptions.push(
    vscode.commands.registerCommand("weztermPane.new", () => {
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      openPane(ext, { cwd });
    })
  );
  ext.subscriptions.push(
    vscode.commands.registerCommand("weztermPane.canvas", () => {
      try {
        const cfg = vscode.workspace.getConfiguration("weztermPane");
        openCanvas(
          ext,
          bridgePath(ext),
          cfg.get<string>("weztermExe") ?? "C:\\Program Files\\WezTerm\\wezterm.exe",
          cfg.get<number>("pollMs") ?? 30
        );
      } catch (err) {
        vscode.window.showErrorMessage(
          err instanceof Error ? err.message : String(err)
        );
      }
    })
  );
  ext.subscriptions.push(
    vscode.commands.registerCommand("weztermPane.attach", () => {
      if (lastPane === undefined) {
        vscode.window.showInformationMessage("No hay ningún pane de WezTerm creado todavía.");
        return;
      }
      openPane(ext, undefined, lastPane);
    })
  );
  ext.subscriptions.push(
    vscode.commands.registerCommand("weztermPane.rebuildBridge", async () => {
      try {
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "Compilando bridge de WezTerm…" },
          () =>
            new Promise<void>((resolve, reject) => {
              const proc = spawn(
                "cargo",
                [
                  "build",
                  "--release",
                  "--manifest-path",
                  path.join(ext.extensionPath, "bridge", "Cargo.toml"),
                ],
                { shell: true }
              );
              proc.on("exit", (code) =>
                code === 0
                  ? resolve()
                  : reject(new Error(`cargo terminó con código ${code}`))
              );
            })
        );
        const src = path.join(
          ext.extensionPath,
          "bridge",
          "target",
          "release",
          "wezterm-bridge.exe"
        );
        const dst = path.join(ext.extensionPath, "bridge", "wezterm-bridge.exe");
        fs.copyFileSync(src, dst);
        vscode.window.showInformationMessage("Bridge de WezTerm compilado e instalado.");
      } catch (err) {
        vscode.window.showErrorMessage(
          err instanceof Error ? err.message : String(err)
        );
      }
    })
  );
}

export function deactivate(): void {}
