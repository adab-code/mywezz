"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.setResizeLogger = setResizeLogger;
exports.cliRaw = cliRaw;
exports.firstPaneSize = firstPaneSize;
exports.resizeMuxWindow = resizeMuxWindow;
const child_process_1 = require("child_process");
let log = () => undefined;
const lastWarning = new Map();
function setResizeLogger(fn) {
    log = fn;
}
function warn(key, message) {
    if (lastWarning.get(key) === message)
        return;
    lastWarning.set(key, message);
    log(message);
}
/** Ejecuta un subcomando de `wezterm cli` con tuberías. `spawnSync` puede
 *  colgarse en Windows con la CLI del mux, así que se usa spawn asíncrono. */
function cliRaw(wezterm, socket, args) {
    return new Promise((resolve) => {
        const env = { ...process.env, WEZTERM_UNIX_SOCKET: socket };
        const child = (0, child_process_1.spawn)(wezterm, ["cli", "--prefer-mux", "--no-auto-start", ...args], {
            env,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
        });
        let stdout = "";
        let done = false;
        const finish = () => {
            if (done)
                return;
            done = true;
            clearTimeout(timer);
            if (child.exitCode === null)
                child.kill();
            resolve(stdout);
        };
        const timer = setTimeout(finish, 5000);
        child.stdout?.on("data", (c) => { stdout += c.toString("utf8"); });
        child.stderr?.on("data", () => undefined);
        child.on("error", finish);
        child.on("exit", finish);
    });
}
/** Tamaño en celdas de cualquier pane del mux. Todas las pestañas comparten la
 *  misma ventana, así que basta con leer la primera fila de `cli list`. */
async function firstPaneSize(wezterm, socket) {
    const out = await cliRaw(wezterm, socket, ["list"]);
    for (const line of out.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 5 || !/^\d+$/.test(parts[2] ?? ""))
            continue;
        const size = (parts[4] ?? "").split("x");
        const cols = Number(size[0]);
        const rows = Number(size[1]);
        if (Number.isFinite(cols) && Number.isFinite(rows) && cols > 0 && rows > 0) {
            return { cols, rows };
        }
    }
    return undefined;
}
/** Localiza y (opcionalmente) redimensiona la ventana del mux de WezTerm.
 *  Se usa PowerShell porque Node no expone user32.dll. La ventana permanece
 *  visible para que WezTerm siga renderizando (`get-text --escapes` del bridge
 *  devuelve una pantalla vacía si está oculta), pero fuera de pantalla y sin
 *  activar: el usuario solo ve el panel TERMINAL de VS Code. */
const PS_WINDOW = String.raw `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class WzWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int ht, bool repaint);
  public struct RECT { public int Left, Top, Right, Bottom; }
  public static IntPtr Find(uint target) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (target != 0 && p != target) return true;
      var c = new StringBuilder(256);
      GetClassName(h, c, c.Capacity);
      if (c.ToString() == "org.wezfurlong.wezterm") found = h;
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
$pidWz = 0
if ($env:WZ_PID -match '^\d+$') { $pidWz = [uint32]$env:WZ_PID }
$h = [WzWin]::Find($pidWz)
if ($h -eq [IntPtr]::Zero) { Write-Output 'NONE'; exit 1 }
# Visible pero sin activar: WezTerm no actualiza el contenido de un pane
# oculto y el comando get-text --escapes devolvería pantallas en blanco.
[void][WzWin]::ShowWindow($h, 4)
$r = New-Object WzWin+RECT
[void][WzWin]::GetWindowRect($h, [ref]$r)
# Fuera de pantalla de forma permanente, sin molestar al usuario.
$x = -30000; $y = -30000
$w = $r.Right - $r.Left; $ht = $r.Bottom - $r.Top
if ($env:WZ_MOVE -eq '1') { $w = [int]$env:WZ_W; $ht = [int]$env:WZ_H }
[void][WzWin]::MoveWindow($h, $x, $y, $w, $ht, $true)
Start-Sleep -Milliseconds 200
[void][WzWin]::GetWindowRect($h, [ref]$r)
Write-Output "$($r.Left),$($r.Top),$($r.Right - $r.Left),$($r.Bottom - $r.Top)"
`;
function windowRect(pid, move) {
    const env = {
        ...process.env,
        WZ_PID: pid ? String(pid) : "",
        WZ_MOVE: move ? "1" : "0",
        WZ_W: String(move?.w ?? 0),
        WZ_H: String(move?.h ?? 0),
    };
    try {
        const r = (0, child_process_1.spawnSync)("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", PS_WINDOW], { env, encoding: "utf8", timeout: 10000, windowsHide: true });
        if (r.status !== 0)
            return undefined;
        const line = (r.stdout ?? "").trim().split(/\r?\n/).pop() ?? "";
        const nums = line.split(",").map(Number);
        if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n)))
            return undefined;
        return { x: nums[0], y: nums[1], w: nums[2], h: nums[3] };
    }
    catch {
        return undefined;
    }
}
function pidFromSocket(socket) {
    const m = /gui-sock-(\d+)/i.exec(socket);
    return m ? Number(m[1]) : undefined;
}
/** Ajusta la ventana del mux al tamaño del panel de VS Code.
 *
 *  WezTerm redimensiona los panes con la ventana, así que no hacen falta panes
 *  auxiliares: se mide la ventana, se calculan los píxeles objetivo y se
 *  corrige en bucle hasta que `cli list` devuelve exactamente cols x rows.
 *  La ventana queda visible pero fuera de pantalla; solo se ve el panel de
 *  VS Code. */
async function resizeMuxWindow(wezterm, socket, cols, rows) {
    const pid = pidFromSocket(socket);
    const initial = await firstPaneSize(wezterm, socket);
    if (!initial)
        return;
    // Siempre la dejamos visible y fuera de pantalla, incluso si el tamaño ya coincide.
    const currentRect = windowRect(pid);
    if (!currentRect) {
        warn("window", "[resize] no se encontró la ventana del mux de WezTerm");
        return;
    }
    if (initial.cols === cols && initial.rows === rows)
        return;
    let w = Math.max(200, Math.round((currentRect.w * cols) / initial.cols));
    let h = Math.max(200, Math.round((currentRect.h * rows) / initial.rows));
    for (let attempt = 0; attempt < 4; attempt++) {
        const moved = windowRect(pid, { w, h });
        if (!moved)
            return;
        await new Promise((resolve) => setTimeout(resolve, 120));
        const size = await firstPaneSize(wezterm, socket);
        if (!size)
            return;
        if (size.cols === cols && size.rows === rows)
            return;
        const dc = cols - size.cols;
        const dr = rows - size.rows;
        const nextW = w + Math.round((dc * moved.w) / Math.max(1, size.cols));
        const nextH = h + Math.round((dr * moved.h) / Math.max(1, size.rows));
        if (nextW === w && nextH === h)
            break; // WezTerm limitó el tamaño de ventana
        w = nextW;
        h = nextH;
    }
    const final = await firstPaneSize(wezterm, socket);
    if (final && (final.cols !== cols || final.rows !== rows)) {
        warn(`size-${cols}x${rows}`, `[resize] mux ${final.cols}x${final.rows} (panel ${cols}x${rows}; límite de ventana)`);
    }
}
