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
exports.openCanvas = openCanvas;
const vscode = __importStar(require("vscode"));
const child_process_1 = require("child_process");
const path = __importStar(require("path"));
const resize_1 = require("./resize");
const muxlink_1 = require("./muxlink");
function openCanvas(context, bridge, wezterm, pollMs, theme, attachPane, socket) {
    const panel = vscode.window.createWebviewPanel("weztermCanvas", attachPane !== undefined ? `WezTerm #${attachPane} (Canvas)` : "WezTerm (Canvas)", vscode.ViewColumn.Active, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
            vscode.Uri.file(path.dirname(bridge)),
            vscode.Uri.file(path.join(context.extensionPath, "wasm-pkg")),
        ],
    });
    const env = { ...process.env };
    env.WEZTERM_PANE_EXE = wezterm;
    // El bridge es solo respaldo; el refresco real va por el enlace persistente.
    env.WEZTERM_PANE_POLL_MS = "60000";
    if (socket)
        env.WEZTERM_UNIX_SOCKET = socket;
    else
        delete env.WEZTERM_UNIX_SOCKET;
    // El mux headless no tiene pane enfocado: la CLI usa el pane 0 como origen.
    env.WEZTERM_PANE = "0";
    let child;
    let pane;
    let ownsHelpers = false;
    let pendingScrollback;
    let readBuffer = "";
    let link;
    let lastSnapshot = "";
    let lastSnapshotAt = 0;
    let snapshotPending = false;
    let fallbackTimer;
    let earlyInput = "";
    const post = (msg) => panel.webview.postMessage(msg);
    // Fallback mientras el proxy arranca: `--no-paste` evita que OpenCode/nvim
    // reciban las teclas como un pegado y no las dibujen.
    const sendTextFallback = (target, data) => {
        // Aparece en exthost.log: si se repite, el proxy compartido no está vivo.
        console.log(`[wezterm canvas] fallback CLI pane ${target}: ${JSON.stringify(data).slice(0, 60)}`);
        const child = (0, child_process_1.spawn)(wezterm, ["cli", "--prefer-mux", "--no-auto-start", "send-text",
            "--pane-id", String(target), "--no-paste", "--", data], { env, stdio: "ignore", windowsHide: true });
        child.on("error", () => undefined);
    };
    // Instantánea bajo demanda: sustituye el `get-text` periódico por una
    // llamada cada vez que el mux notifica un cambio de render.
    const snapshot = () => {
        if (pane === undefined || snapshotPending)
            return;
        snapshotPending = true;
        const snap = (0, child_process_1.spawn)(wezterm, ["cli", "--prefer-mux", "--no-auto-start", "get-text",
            "--pane-id", String(pane), "--escapes"], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        let out = Buffer.alloc(0);
        snap.stdout?.on("data", (b) => { out = Buffer.concat([out, b]); });
        snap.on("error", () => { snapshotPending = false; });
        snap.on("close", () => {
            snapshotPending = false;
            // Marca el refresco aunque no cambiase: si no, el watchdog vuelve a
            // lanzar un proceso por frame aunque el pane esté quiescente.
            lastSnapshotAt = Date.now();
            const text = out.toString("utf8").replace(/[\r\n]+$/, "");
            if (text && text !== lastSnapshot) {
                lastSnapshot = text;
                post({ t: "write", data: text });
            }
        });
    };
    // Compartimos el proxy con las terminales: se abre antes del bridge y antes
    // de conocer el pane, así las primeras teclas ya pueden ir por el socket.
    if (socket)
        link = (0, muxlink_1.acquireMuxLink)(wezterm, socket, snapshot);
    child = (0, child_process_1.spawn)(bridge, [], { env, stdio: ["pipe", "pipe", "pipe"] });
    child.stdout?.on("data", (buf) => {
        readBuffer += buf.toString("utf8");
        const lines = readBuffer.split("\n");
        readBuffer = lines.pop() ?? "";
        for (const line of lines) {
            if (!line.trim())
                continue;
            let evt;
            try {
                evt = JSON.parse(line);
            }
            catch {
                continue;
            }
            if (evt.t === "ready" && evt.pane !== undefined) {
                pane = evt.pane;
                post({ t: "ready", pane });
                if (earlyInput) {
                    const data = earlyInput;
                    earlyInput = "";
                    if (!(link?.ready && link.write(pane, data)))
                        sendTextFallback(pane, data);
                }
                if (socket && !fallbackTimer) {
                    snapshot();
                    fallbackTimer = setInterval(() => {
                        if (pane === undefined)
                            return;
                        if (link?.ready && Date.now() - lastSnapshotAt < 2000)
                            return;
                        snapshot();
                    }, Math.max(pollMs, 30));
                }
                // El bridge intenta el resize nada más crear el pane, cuando todavía
                // no tiene hermanos. Con los auxiliares en sitio pedimos un segundo
                // resize para que el tamaño sea exacto también en el Canvas.
                if (socket) {
                    void (0, resize_1.ensurePaneHelpers)(wezterm, socket, pane)
                        .then((created) => {
                        ownsHelpers = created;
                        post({ t: "resizeNow" });
                    })
                        .catch((err) => post({ t: "error", message: String(err) }));
                }
                if (pendingScrollback) {
                    child?.stdin?.write(JSON.stringify({ t: "scrollback", pane, ...pendingScrollback }) + "\n");
                    pendingScrollback = undefined;
                }
            }
            else if (evt.t === "write" && evt.data !== undefined) {
                if (link?.ready && Date.now() - lastSnapshotAt < 250)
                    break;
                post({ t: "write", data: evt.data });
            }
            else if (evt.t === "scrollback" && evt.data !== undefined) {
                post({ t: "scrollback", pane: evt.pane, data: evt.data });
            }
            else if (evt.t === "error") {
                post({ t: "error", message: evt.message });
            }
        }
    });
    panel.webview.onDidReceiveMessage((msg) => {
        switch (msg.t) {
            case "start":
                if (attachPane !== undefined) {
                    child?.stdin?.write(JSON.stringify({
                        t: "attach",
                        pane: attachPane,
                        cols: msg.cols,
                        rows: msg.rows,
                    }) + "\n");
                }
                else {
                    child?.stdin?.write(JSON.stringify({
                        t: "spawn",
                        cols: msg.cols,
                        rows: msg.rows,
                        cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
                    }) + "\n");
                }
                break;
            case "clipboard":
                if (typeof msg.text === "string") {
                    void vscode.env.clipboard.writeText(msg.text);
                }
                break;
            case "input":
                if (pane === undefined) {
                    earlyInput += msg.data;
                    break;
                }
                if (!(link?.ready && link.write(pane, msg.data)))
                    sendTextFallback(pane, msg.data);
                break;
            case "resize":
                if (pane !== undefined) {
                    child?.stdin?.write(JSON.stringify({
                        t: "resize",
                        pane,
                        cols: msg.cols,
                        rows: msg.rows,
                    }) + "\n");
                }
                break;
            case "scrollback": {
                const request = { from: Number(msg.from) || -20000, to: Number(msg.to) || -1 };
                if (pane !== undefined) {
                    child?.stdin?.write(JSON.stringify({ t: "scrollback", pane, ...request }) + "\n");
                }
                else {
                    pendingScrollback = request;
                }
                break;
            }
            case "openLink":
                if (typeof msg.url === "string") {
                    vscode.env.openExternal(vscode.Uri.parse(msg.url));
                }
                break;
            case "copy":
                if (typeof msg.text === "string") {
                    void vscode.env.clipboard.writeText(msg.text);
                }
                break;
            case "title":
                if (typeof msg.title === "string") {
                    panel.title = msg.title.trim().slice(0, 200) || "WezTerm (Canvas)";
                }
                break;
            case "clipboardRead":
                void vscode.env.clipboard.readText().then((text) => post({ t: "clipboardData", text }));
                break;
            case "renderer":
                console.log(`[wezterm canvas] renderer=${String(msg.value)}`);
                break;
        }
    });
    panel.onDidDispose(() => {
        if (fallbackTimer)
            clearInterval(fallbackTimer);
        link?.dispose();
        if (pane !== undefined) {
            child?.stdin?.write(JSON.stringify({ t: "kill", pane }) + "\n");
            if (ownsHelpers && socket) {
                void (0, resize_1.releasePaneHelpers)(wezterm, socket, pane).catch(() => undefined);
            }
        }
        child?.kill();
    });
    const wasmJs = panel.webview.asWebviewUri(vscode.Uri.file(path.join(context.extensionPath, "wasm-pkg", "wezterm_wasm.js"))).toString();
    panel.webview.html = getHtml(wasmJs, panel.webview.cspSource, theme);
}
function getHtml(wasmJs, cspSource, theme) {
    const nonce = Math.random().toString(36).slice(2);
    // Evita que un valor de la config pueda cerrar la etiqueta <script>.
    const themeJson = JSON.stringify(theme).replace(/</g, "\\u003c");
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src ${cspSource} 'nonce-${nonce}' 'wasm-unsafe-eval'; connect-src ${cspSource} data:;">
<title>WezTerm Canvas</title>
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: ${theme.background}; }
  canvas { display: block; width: 100%; height: 100%; cursor: text; }
  #focus { position: absolute; top: 0; left: 0; width: 1px; height: 1px; opacity: 0; border: 0; }
  #status { position: absolute; top: 0; right: 8px; font: 10px sans-serif; color: #6c7086; opacity: .75; pointer-events: none; }
  #perf { display: none; position: absolute; bottom: 4px; right: 8px; font: 10px monospace; color: #a6e3a1; background: #0009; padding: 2px 5px; border-radius: 3px; pointer-events: none; }
  #searchbar { display: none; position: absolute; top: 4px; left: 8px; align-items: center; gap: 6px; background: ${theme.background}; border: 1px solid ${theme.selectionBg}; border-radius: 3px; padding: 3px 6px; font: 12px sans-serif; color: ${theme.foreground}; z-index: 2; }
  #searchbar input { background: transparent; border: 0; outline: 0; color: ${theme.foreground}; font: 12px sans-serif; width: 260px; }
  #searchCount { opacity: .7; white-space: nowrap; }
</style>
</head>
<body>
<canvas id="screen"></canvas>
<div id="status">cargando núcleo WezTerm…</div>
<div id="perf"></div>
<div id="searchbar"><input id="searchInput" type="text" autocomplete="off" spellcheck="false" placeholder="Buscar en scrollback (F3)"><span id="searchCount"></span></div>
<input id="focus" type="text" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const PERF = ${process.env.WEZTERM_PANE_PERF ? "true" : "false"};

// ── Entrada agrupada: un proceso send-text por ráfaga, no por tecla ──
let pendingInput = '', inputTimer = 0;
function flushInput() {
  if (inputTimer) { clearTimeout(inputTimer); inputTimer = 0; }
  if (pendingInput) { vscode.postMessage({ t: 'input', data: pendingInput }); pendingInput = ''; }
}
function sendInput(data) {
  if (!data) return;
  if (/[\\x00-\\x1f\\x7f]/.test(data)) {
    flushInput(); vscode.postMessage({ t: 'input', data }); return;
  }
  pendingInput += data;
  if (!inputTimer) inputTimer = window.setTimeout(flushInput, 8);
}

// ── Renderer GPU (WebGL2): dibuja las celdas del core con un atlas ──
const GL_VS = '#version 300 es\\n' +
  'in vec2 a_corner; in vec4 a_pos; in vec4 a_uv; in vec4 a_fg; in vec4 a_bg; in float a_flags;' +
  'uniform vec2 u_res; out vec2 v_uv; out vec4 v_fg; out vec4 v_bg; out float v_flags; out vec2 v_local;' +
  'void main(){ vec2 p=a_pos.xy+a_corner*a_pos.zw; vec2 c=(p/u_res)*2.0-1.0;' +
  ' gl_Position=vec4(c.x,-c.y,0.0,1.0); v_uv=mix(a_uv.xy,a_uv.zw,a_corner);' +
  ' v_fg=a_fg; v_bg=a_bg; v_flags=a_flags; v_local=a_corner; }';
const GL_FS = '#version 300 es\\n' +
  'precision highp float; uniform sampler2D u_atlas;' +
  'in vec2 v_uv; in vec4 v_fg; in vec4 v_bg; in float v_flags; in vec2 v_local; out vec4 outColor;' +
  'void main(){ float a=texture(u_atlas,v_uv).a; vec4 c=mix(v_bg,vec4(v_fg.rgb,1.0),a);' +
  ' int f=int(v_flags+0.5); if((f&1)!=0 && v_local.y>0.86) c=v_fg;' +
  ' outColor=vec4(c.rgb,1.0); }';
let glProg = null, glVao = null, glBuf = null, glTex = null, glLoc = null;
const ATLAS_SIZE = 2048;
let atlasCanvas = null, actx = null, atlasCols = 0, atlasNext = 1, atlasDirty = true;
let glyphW = 16, glyphH = 20;
const glyphCache = new Map(), colorCache = new Map();
const PRELOAD = (function () {
  let s = '';
  for (let i = 32; i < 127; i++) s += String.fromCharCode(i);
  const ranges = [[0x2500,0x2600],[0x25a0,0x2600],[0x2190,0x2200],[0x2800,0x2900],[0xe000,0xe0a0]];
  for (const r of ranges) for (let i = r[0]; i < r[1]; i++) s += String.fromCharCode(i);
  return s;
})();

function glShader(type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    console.warn(gl.getShaderInfoLog(s)); gl.deleteShader(s); return null;
  }
  return s;
}
function initGLShaders() {
  const vs = glShader(gl.VERTEX_SHADER, GL_VS), fs = glShader(gl.FRAGMENT_SHADER, GL_FS);
  if (!vs || !fs) return false;
  const p = gl.createProgram();
  gl.attachShader(p, vs); gl.attachShader(p, fs); gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { console.warn(gl.getProgramInfoLog(p)); return false; }
  glProg = p;
  glVao = gl.createVertexArray(); gl.bindVertexArray(glVao);
  const corners = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, corners);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0,0, 1,0, 0,1, 1,1]), gl.STATIC_DRAW);
  const cl = gl.getAttribLocation(p, 'a_corner');
  gl.enableVertexAttribArray(cl); gl.vertexAttribPointer(cl, 2, gl.FLOAT, false, 0, 0);
  glBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, glBuf);
  const stride = 17 * 4;
  const attrs = [['a_pos',4,0],['a_uv',4,16],['a_fg',4,32],['a_bg',4,48],['a_flags',1,64]];
  for (const a of attrs) {
    const loc = gl.getAttribLocation(p, a[0]);
    if (loc >= 0) {
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, a[1], gl.FLOAT, false, stride, a[2]);
      // Sin divisor, cada vértice del quad consume una celda distinta y el
      // render completo (incluido el color de selección) sale torcido.
      gl.vertexAttribDivisor(loc, 1);
    }
  }
  gl.bindVertexArray(null);
  glTex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, glTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  glLoc = { res: gl.getUniformLocation(p,'u_res'), atlas: gl.getUniformLocation(p,'u_atlas'),
    prog: p, vs, fs };
  gl.useProgram(p); gl.uniform1i(glLoc.atlas, 0);
  gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
  return true;
}
function rgba(c) {
  if (!c) return [1,1,1,1];
  let v = colorCache.get(c); if (v) return v;
  if (c.charAt(0) === '#') {
    const h = c.slice(1), n = parseInt(h.length === 8 ? h.slice(0,6) : h, 16);
    v = [((n>>16)&255)/255, ((n>>8)&255)/255, (n&255)/255, h.length === 8 ? parseInt(h.slice(6,8),16)/255 : 1];
  } else {
    const m = c.match(/[0-9.]+/g);
    v = m && m.length >= 3 ? [Math.min(1,+m[0]/255),Math.min(1,+m[1]/255),Math.min(1,+m[2]/255),m[3]!==undefined?Math.min(1,+m[3]):1] : [1,1,1,1];
  }
  colorCache.set(c, v); return v;
}
function uploadAtlas() {
  gl.bindTexture(gl.TEXTURE_2D, glTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlasCanvas);
  const err = gl.getError();
  if (err !== gl.NO_ERROR) {
    console.warn('[wezterm gl] atlas', err);
    atlasDirty = true;
    return;
  }
  atlasDirty = false;
}
function ensureAtlas() {
  const dpr = window.devicePixelRatio || 1;
  const gw = Math.ceil(charW * dpr) + 2, gh = Math.ceil(charH * dpr) + 2;
  if (atlasCanvas && gw === glyphW && gh === glyphH) return;
  glyphW = gw; glyphH = gh; atlasCols = Math.floor(ATLAS_SIZE / glyphW);
  atlasCanvas = document.createElement('canvas');
  atlasCanvas.width = ATLAS_SIZE; atlasCanvas.height = ATLAS_SIZE;
  actx = atlasCanvas.getContext('2d'); actx.textBaseline = 'top';
  glyphCache.clear(); atlasNext = 1;
  glyphCache.set('', { u0:0, v0:0, u1:1/ATLAS_SIZE, v1:1/ATLAS_SIZE });
  for (let i = 0; i < PRELOAD.length; i++) glyph(PRELOAD.charAt(i), false, false);
  uploadAtlas();
}
function glyph(ch, bold, italic) {
  const key = ch + (bold ? 'B' : '') + (italic ? 'I' : '');
  const hit = glyphCache.get(key); if (hit) return hit;
  if (atlasNext >= atlasCols * atlasCols) return glyphCache.get('');
  const idx = atlasNext++;
  const x = (idx % atlasCols) * glyphW, y = Math.floor(idx / atlasCols) * glyphH;
  actx.clearRect(x, y, glyphW, glyphH);
  actx.fillStyle = '#fff';
  actx.font = (bold ? 'bold ' : '') + (italic ? 'italic ' : '') + FONT_SIZE * (window.devicePixelRatio || 1) + 'px ' + FONT_FAMILY;
  actx.fillText(ch, x + 1, y + 1);
  const g = { u0:x/ATLAS_SIZE, v0:y/ATLAS_SIZE, u1:(x+glyphW)/ATLAS_SIZE, v1:(y+glyphH)/ATLAS_SIZE };
  glyphCache.set(key, g); atlasDirty = true; return g;
}
// Buffer de instancias persistente: solo se reescriben/suben las filas que
// cambiaron. Antes se reconstruía y subía la pantalla completa en cada frame.
let gpuData = null, gpuRows = [], gpuBytes = 0, gpuCols = 0, gpuRowsCount = 0;
let lastGlobal = '', perfFrames = [], lastPerfAt = 0, frameCost = 0;
let snapMs = 0, lastWriteAt = 0, lastPixelCheck = 0, glPixelSample = null;
const perfEl = document.getElementById('perf');
if (PERF && perfEl) perfEl.style.display = 'block';

function hashColor(c) {
  const v = rgba(c);
  return (((v[0]*255)|0) << 16) | (((v[1]*255)|0) << 8) | ((v[2]*255)|0);
}
function hashRow(row) {
  if (!row) return 0;
  let h = 2166136261;
  for (let x = 0; x < cols; x++) {
    const c = row[x]; if (!c) continue;
    h = Math.imul(h ^ (c.ch || ' ').charCodeAt(0), 16777619);
    h = Math.imul(h ^ hashColor(c.fg || FG), 16777619);
    h = Math.imul(h ^ hashColor(c.bg || BG), 16777619);
    h = Math.imul(h ^ ((c.bold?1:0)|(c.italic?2:0)|(c.underline?4:0)|(c.reverse?8:0)|(c.link?16:0)), 16777619);
  }
  return h >>> 0;
}
function globalStateKey() {
  const sel = selStart && selEnd ? selStart.x + ',' + selStart.y + '-' + selEnd.x + ',' + selEnd.y : '-';
  return [cursorX, cursorY, cursorStyle, cursorVisible && cursorBlink && blinkOn ? 1 : 0,
    viewOffset, sel, searchMatches.length, searchIndex, bellUntil > Date.now() ? 1 : 0].join('|');
}
function writeQuad(p, x, y, w, h, fg, bg, g, flags) {
  const f = fg || [1,1,1,1], b = bg || [0,0,0,1], uv = g || glyphCache.get('');
  gpuData[p++]=x; gpuData[p++]=y; gpuData[p++]=w; gpuData[p++]=h;
  gpuData[p++]=uv.u0; gpuData[p++]=uv.v0; gpuData[p++]=uv.u1; gpuData[p++]=uv.v1;
  gpuData[p++]=f[0]; gpuData[p++]=f[1]; gpuData[p++]=f[2]; gpuData[p++]=f[3];
  gpuData[p++]=b[0]; gpuData[p++]=b[1]; gpuData[p++]=b[2]; gpuData[p++]=b[3];
  gpuData[p++]=flags || 0;
  return p;
}
function glStatus(tag) {
  if (!PERF || !perfEl) return;
  const err = gl.getError();
  if (err !== gl.NO_ERROR) console.warn('[wezterm gl]', tag, err);
}
function assertGLFrame() {
  if (!PERF || !perfEl) return;
  const p = glProg;
  let ok = gl.getProgramParameter(p, gl.LINK_STATUS);
  let stage = 'program';
  if (ok) {
    stage = 'vertex';
    ok = gl.getShaderParameter(glLoc.vs, gl.COMPILE_STATUS);
  }
  if (ok) {
    stage = 'fragment';
    ok = gl.getShaderParameter(glLoc.fs, gl.COMPILE_STATUS);
  }
  if (ok) {
    stage = 'uniforms';
    ok = glLoc.res !== null && glLoc.atlas !== null;
  }
  if (!ok) {
    console.error('[wezterm gl] shader falló al dibujar en', stage,
      gl.getShaderInfoLog(glLoc.vs), gl.getShaderInfoLog(glLoc.fs), gl.getProgramInfoLog(p));
    perfEl.textContent = 'WebGL roto: ' + stage;
  }
}
function drawGL() {
  const t0 = performance.now();
  const w = canvas.clientWidth, h = canvas.clientHeight;
  gl.viewport(0, 0, canvas.width, canvas.height);
  const bg = rgba(BG);
  gl.clearColor(bg[0], bg[1], bg[2], 1); gl.clear(gl.COLOR_BUFFER_BIT);
  ensureAtlas();
  const needed = (rows * cols + 64) * 17;
  if (!gpuData || gpuData.length < needed || gpuCols !== cols || gpuRowsCount !== rows) {
    gpuData = new Float32Array(needed);
    gpuRows = []; gpuBytes = 0; gpuCols = cols; gpuRowsCount = rows;
  }
  const gk = globalStateKey();
  const force = gk !== lastGlobal;
  lastGlobal = gk;
  let dirtyStart = Infinity, dirtyEnd = 0;
  const total = scrollback.length + cells.length;
  for (let y = 0; y < rows; y++) {
    const row = visibleRow(y);
    const hash = hashRow(row);
    if (!force && gpuRows[y] === hash) continue;
    let p = y * cols * 17;
    for (let x = 0; x < cols; x++) {
      const cell = (row && row[x]) || { ch: ' ', fg: null, bg: null };
      let fg = rgba(cell.fg || FG), bgc = rgba(cell.bg || BG);
      if (cell.reverse) { const t = fg; fg = bgc; bgc = t; }
      if (inSelection(x, y)) bgc = rgba(SEL_BG);
      let flags = (cell.underline || cell.link) ? 1 : 0;
      if (viewOffset === 0 && cursorVisible && cursorBlink && blinkOn && y === cursorY && x === cursorX && cursorStyle === 'block') {
        fg = rgba(CURSOR_FG); bgc = rgba(CURSOR_BG);
      }
      for (let k = 0; k < searchMatches.length; k++) {
        const m = searchMatches[k];
        if (m.row - (total - rows - viewOffset) === y && x >= m.x && x < m.x + m.len) {
          bgc = rgba(k === searchIndex ? '#f38ba8' : '#f9e2af'); break;
        }
      }
      p = writeQuad(p, x*charW, y*charH, charW, charH, fg, bgc, glyph(cell.ch || ' ', !!cell.bold, !!cell.italic), flags);
    }
    gpuRows[y] = hash;
    dirtyStart = Math.min(dirtyStart, y * cols * 17);
    dirtyEnd = Math.max(dirtyEnd, p);
  }
  // Cursores no-bloque, aviso de scrollback y campana van al final del buffer.
  let p = rows * cols * 17;
  if (viewOffset === 0 && cursorVisible && cursorBlink && blinkOn && cursorStyle !== 'block') {
    const cell = cells[cursorY] && cells[cursorY][cursorX];
    const fg = rgba((cell && cell.fg) || FG), cb = rgba(CURSOR_BG);
    if (cursorStyle === 'underline') p = writeQuad(p, cursorX*charW, cursorY*charH+charH-2, charW, 2, fg, cb, glyphCache.get(''), 0);
    else p = writeQuad(p, cursorX*charW, cursorY*charH, 2, charH, fg, cb, glyphCache.get(''), 0);
  }
  if (viewOffset > 0) {
    const label = 'scrollback: -' + viewOffset + '  (scroll down / Esc to return)';
    const c = rgba('#f9e2af'), b = rgba(BG);
    for (let i = 0; i < label.length; i++)
      p = writeQuad(p, 8 + i*charW, h - charH - 4, charW, charH, c, b, glyph(label.charAt(i), false, false), 0);
  }
  if (bellUntil > Date.now()) {
    const c = rgba('#f38ba8'), blank = glyphCache.get('');
    p = writeQuad(p,0,0,w,2,c,c,blank,0); p = writeQuad(p,0,h-2,w,2,c,c,blank,0);
    p = writeQuad(p,0,0,2,h,c,c,blank,0); p = writeQuad(p,w-2,0,2,h,c,c,blank,0);
  }
  dirtyStart = Math.min(dirtyStart, rows * cols * 17);
  dirtyEnd = Math.max(dirtyEnd, p);
  if (atlasDirty) uploadAtlas();
  gl.useProgram(glProg); gl.bindVertexArray(glVao); gl.bindBuffer(gl.ARRAY_BUFFER, glBuf);
  if (gpuBytes !== gpuData.byteLength) {
    gl.bufferData(gl.ARRAY_BUFFER, gpuData.byteLength, gl.DYNAMIC_DRAW);
    gpuBytes = gpuData.byteLength;
    dirtyStart = 0; dirtyEnd = p;
  }
  if (dirtyEnd > dirtyStart)
    gl.bufferSubData(gl.ARRAY_BUFFER, dirtyStart*4, gpuData.subarray(dirtyStart, dirtyEnd));
  gl.uniform2f(glLoc.res, w, h);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, glTex);
  gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, p / 17);
  assertGLFrame();
  glStatus('draw');
  if (PERF && t0 - lastPixelCheck > 2000) {
    lastPixelCheck = t0;
    const px = new Uint8Array(4);
    gl.readPixels(canvas.width - 2, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const expect = rgba(BG);
    const same = Math.abs(px[0] - expect[0]*255) <= 2 && Math.abs(px[1] - expect[1]*255) <= 2 &&
      Math.abs(px[2] - expect[2]*255) <= 2 && px[3] === 255;
    if (!same) console.warn('[wezterm gl] píxel inesperado', Array.from(px), 'esperado', expect);
    glPixelSample = Array.from(px);
  }
  gl.bindVertexArray(null);
  frameCost = performance.now() - t0;
  perfFrames.push(t0);
  while (perfFrames.length && t0 - perfFrames[0] > 1000) perfFrames.shift();
  if (PERF && perfEl && t0 - lastPerfAt > 400) {
    lastPerfAt = t0;
    perfEl.textContent = perfFrames.length + ' fps · ' + frameCost.toFixed(2) + ' ms/frame · ' +
      snapMs.toFixed(0) + ' ms/snap · px=' + (glPixelSample ? glPixelSample.slice(0,3).join(',') : '?');
  }
}
let canvas = document.getElementById('screen');
let gl = null;
try { gl = canvas.getContext('webgl2', { alpha:false, antialias:false, powerPreference:'high-performance' }); } catch (e) { gl = null; }
if (gl && !initGLShaders()) {
  const fresh = canvas.cloneNode(false);
  canvas.replaceWith(fresh);
  canvas = fresh;
  gl = null;
}
const ctx = gl ? document.createElement('canvas').getContext('2d') : canvas.getContext('2d', { alpha:false });
const input = document.getElementById('focus');
const statusEl = document.getElementById('status');
function coreStatus() {
  return (wasm ? 'WezTerm core (WASM)' : 'renderer compatible') + (gl ? ' · WebGL2' : ' · Canvas 2D');
}

// ── Núcleo real de WezTerm compilado a WASM (con fallback al parser TS) ──
const WASM_JS = '${wasmJs}';
let wasm = null;
import(WASM_JS).then(async m => {
  if (typeof m.default === 'function') await m.default();
  wasm = m;
  if (statusEl) statusEl.textContent = coreStatus();
}).catch(() => {
  if (statusEl) statusEl.textContent = coreStatus();
});

// ── Colores y fuente leídos de ~/.config/wezterm/wezterm.lua ──
const THEME = ${themeJson};
const COLORS = THEME.ansi;
const BG = THEME.background, FG = THEME.foreground;
const CURSOR_BG = THEME.cursorBg, CURSOR_FG = THEME.cursorFg;
const SEL_BG = THEME.selectionBg + 'aa';
const FONT_FAMILY = '"' + THEME.fontFamily + '", "JetBrains Mono", Consolas, "Courier New", monospace';
const FONT_SIZE = THEME.fontSize, LINE_HEIGHT = THEME.lineHeight;
const MAX_SCROLLBACK = THEME.scrollbackLines;

let cols = 80, rows = 24, charW = 8, charH = 14;
let cells = [], cursorX = 0, cursorY = 0;
let cursorStyle = 'block', cursorBlink = true, blinkOn = true, cursorVisible = true;
let scrollback = [];       // committed rows (oldest first)
let viewOffset = 0;        // 0 = live; N = N lines scrolled up
let attrs = { fg: null, bg: null, bold: false, italic: false, underline: false, reverse: false, link: null };
const defaultAttrs = { ...attrs };
let palette256 = null;

// Modos DEC que el programa dentro del pane activa (SEC/DECSET).
const decModes = new Set();
let bracketedPaste = false;
let mouseSgr = false, mouseReport = false, mouseMotion = false, mouseAny = false;
let lastMouseKey = '';
let searchQuery = '', searchMatches = [], searchIndex = 0;
let bellUntil = 0;
function syncModes() {
  bracketedPaste = decModes.has('?2004');
  mouseSgr = decModes.has('?1006');
  mouseReport = ['?1000', '?1002', '?1003', '?1015', '?1006'].some(m => decModes.has(m));
  mouseMotion = decModes.has('?1002') || decModes.has('?1003');
  mouseAny = decModes.has('?1003');
}
function flashBell() {
  bellUntil = Date.now() + 140;
  if (statusEl) statusEl.textContent = 'campana';
  setTimeout(() => {
    if (Date.now() >= bellUntil && statusEl) {
      statusEl.textContent = coreStatus();
    }
    draw();
  }, 180);
}
function modifierBits(e) {
  return 1 + (e.shiftKey ? 1 : 0) + (e.altKey ? 2 : 0) + (e.ctrlKey ? 4 : 0);
}
function sendMouse(code, x, y, motion, e, release) {
  if (!mouseSgr) return; // SGR 1006: único formato que implementamos
  let mod = 0;
  if (e.shiftKey) mod += 4;
  if (e.altKey) mod += 8;
  if (e.ctrlKey) mod += 16;
  const b = code + mod + (motion ? 32 : 0);
  sendInput('\\x1b[<' + b + ';' + x + ';' + y + (release ? 'm' : 'M'));
}

function color256(n) {
  if (n < 16) return COLORS[n];
  if (n < 232) {
    const c = n - 16, r = Math.floor(c / 36), g = Math.floor((c % 36) / 6), b = c % 6;
    const v = i => i === 0 ? 0 : 55 + i * 40;
    return 'rgb(' + v(r) + ',' + v(g) + ',' + v(b) + ')';
  }
  const g = n - 232, v = 8 + g * 10;
  return 'rgb(' + v + ',' + v + ',' + v + ')';
}

function wasmColor(v, fallback) {
  if (!v || v === 'd') return fallback;
  if (v[0] === 'p') return color256(parseInt(v.slice(1), 10));
  return v;
}
function applyWasm(data) {
  if (!wasm) return false;
  // get-text --escapes devuelve un repintado completo de la pantalla, sin
  // borrado inicial. Recrear el Terminal garantiza el mismo estado que
  // initGrid() y evita que las filas se desplacen en cada sondeo.
  wasm.init(cols, rows);
  wasm.feed(new TextEncoder().encode(data));
  const snap = JSON.parse(wasm.render());
  (snap.rows || []).forEach((row, y) => {
    const target = cells[y];
    if (!target) return;
    (row.cells || []).forEach(c => {
      const cell = target[c.x];
      if (!cell) return;
      cell.ch = c.t;
      cell.fg = wasmColor(c.fg, null);
      cell.bg = wasmColor(c.bg, null);
      cell.bold = !!c.b;
      cell.italic = !!c.i;
      cell.underline = !!c.u;
      cell.reverse = !!c.r;
      for (let k = 1; k < (c.w || 1) && c.x + k < cols; k++) {
        const next = target[c.x + k];
        if (next) { next.ch = ''; next.fg = cell.fg; next.bg = cell.bg; }
      }
    });
  });
  if (snap.cursor) {
    cursorX = Math.min(cols - 1, Math.max(0, snap.cursor.x));
    cursorY = Math.min(rows - 1, Math.max(0, snap.cursor.y));
    const shape = snap.cursor.shape || '';
    cursorStyle = shape.includes('Underline') ? 'underline' : shape.includes('Bar') ? 'bar' : 'block';
    cursorBlink = shape.includes('Blinking');
    cursorVisible = snap.cursor.vis !== false;
  }
  return true;
}

function makeCell(ch, a) {
  return { ch: ch || ' ', fg: a.fg, bg: a.bg, bold: a.bold, italic: a.italic,
           underline: a.underline, reverse: a.reverse, link: a.link };
}
function blank() { return makeCell(' ', defaultAttrs); }
function newRow() { return new Array(cols).fill(0).map(blank); }
function initGrid() {
  cells = [];
  for (let y = 0; y < rows; y++) cells.push(newRow());
  cursorX = 0; cursorY = 0;
}
function resizeGrid(nc, nr) {
  cols = nc; rows = nr;
  const old = cells;
  cells = [];
  for (let y = 0; y < nr; y++) {
    const row = old[y] || [];
    const next = new Array(cols).fill(0).map((_, x) => row[x] || blank());
    cells.push(next);
  }
  cursorX = Math.min(cursorX, cols - 1);
  cursorY = Math.min(cursorY, rows - 1);
}
function commitRow(row) {
  scrollback.push(row);
  if (scrollback.length > MAX_SCROLLBACK) scrollback.shift();
}

// El WASM reconstruye la pantalla en cada instantánea y no guarda historia:
// pedimos al bridge las líneas reales del scrollback del mux y las renderizamos
// en una rejilla temporal para conservar colores y atributos.
function applyScrollback(data) {
  const text = data.replace(/\\r?\\n$/, '');
  const lineCount = text.split('\\n').length;
  const saved = { rows, cells, cursorX, cursorY, viewOffset };
  rows = Math.max(1, lineCount);
  cells = [];
  for (let y = 0; y < rows; y++) cells.push(newRow());
  cursorX = 0; cursorY = 0;
  attrs = { ...defaultAttrs };
  parse(text, false);
  const captured = cells.map(row => row.map(cell => ({ ...cell })));
  while (captured.length && captured[captured.length - 1].every(c =>
    !c.ch || c.ch === ' ')) captured.pop();
  scrollback = captured;
  if (scrollback.length > MAX_SCROLLBACK) {
    scrollback = scrollback.slice(-MAX_SCROLLBACK);
  }
  rows = saved.rows; cells = saved.cells;
  cursorX = saved.cursorX; cursorY = saved.cursorY;
  viewOffset = Math.min(saved.viewOffset, scrollback.length);
}

function parse(data, allowCommit) {
  let i = 0;
  while (i < data.length) {
    const c = data[i];
    if (c === '\\x07') { flashBell(); i++; continue; }
    if (c === '\\x1b') {
      const n = data[i + 1];
      if (n === '[') {
        let j = i + 2, seq = '';
        while (j < data.length && !/[A-Za-z@~]/.test(data[j])) { seq += data[j]; j++; }
        handleCSI(seq, data[j]);
        i = j + 1; continue;
      }
      if (n === ']') {
        let j = i + 2;
        let osc = '';
        while (j < data.length && data[j] !== '\\x07' && !(data[j] === '\\x1b' && data[j + 1] === '\\\\')) {
          osc += data[j]; j++;
        }
        handleOSC(osc);
        i = (data[j] === '\\x07') ? j + 1 : Math.min(j + 2, data.length);
        continue;
      }
      i += 2; continue;
    }
    if (c === '\\r') { cursorX = 0; i++; continue; }
    if (c === '\\n') {
      cursorY++;
      if (cursorY >= rows) {
        if (allowCommit && viewOffset === 0) commitRow(cells.shift());
        cells.push(newRow());
        cursorY = rows - 1;
      }
      i++; continue;
    }
    if (c === '\\b') { if (cursorX > 0) cursorX--; i++; continue; }
    if (c === '\\t') { cursorX = Math.min(cols - 1, (Math.floor(cursorX / 8) + 1) * 8); i++; continue; }

    let code = c.charCodeAt(0), len = 1;
    if (code >= 0xF0) { len = 4; code = (code & 0x07) << 18; }
    else if (code >= 0xE0) { len = 3; code = (code & 0x0F) << 12; }
    else if (code >= 0xC0) { len = 2; code = (code & 0x1F) << 6; }
    for (let k = 1; k < len && i + k < data.length; k++)
      code |= (data.charCodeAt(i + k) & 0x3F) << (6 * (len - 1 - k));
    const ch = String.fromCodePoint(code);
    // Wide chars (CJK/emoji) occupy two cells.
    const wide = code >= 0x1100 && (code <= 0x115f || code >= 0x2e80 && code <= 0xa4cf ||
      code >= 0xac00 && code <= 0xd7a3 || code >= 0xf900 && code <= 0xfaff ||
      code >= 0xfe30 && code <= 0xfe6f || code >= 0xff00 && code <= 0xff60 ||
      code >= 0xffe0 && code <= 0xffe6 || code >= 0x1f300);
    if (cursorY >= 0 && cursorY < rows && cursorX >= 0 && cursorX < cols) {
      cells[cursorY][cursorX] = makeCell(ch, attrs);
      if (wide && cursorX + 1 < cols) cells[cursorY][cursorX + 1] = makeCell('', attrs);
    }
    cursorX += wide ? 2 : 1;
    if (cursorX >= cols) {
      cursorX = 0; cursorY++;
      if (cursorY >= rows) {
        if (allowCommit && viewOffset === 0) commitRow(cells.shift());
        cells.push(newRow()); cursorY = rows - 1;
      }
    }
    i += len;
  }
}

function handleOSC(osc) {
  // OSC 8 hyperlinks: 8;;url\\x1b\\\\text\\x1b]8;;\\x1b\\\\
  if (osc.startsWith('8;')) {
    const parts = osc.split(';');
    const url = parts.slice(2).join(';');
    attrs.link = url ? url : null;
    return;
  }
  // OSC 52 — el programa pide copiar al portapapeles.
  if (osc.startsWith('52;')) {
    const parts = osc.split(';');
    if (parts[2] === '?') {
      vscode.postMessage({ t: 'clipboardRead' });
      return;
    }
    if ((parts[1] === 'c' || parts[1] === 's0') && parts.length > 2) {
      try {
        const bin = atob(parts.slice(2).join(';'));
        const bytes = Uint8Array.from(bin, ch => ch.charCodeAt(0));
        vscode.postMessage({ t: 'clipboard', text: new TextDecoder().decode(bytes) });
      } catch { /* base64 inválido: se ignora */ }
    }
    return;
  }
  // OSC 0/1/2 — título de la pestaña (1 es el título del icono).
  if (/^(0|1|2);/.test(osc)) {
    vscode.postMessage({ t: 'title', title: osc.slice(2).slice(0, 200) });
    return;
  }
  // OSC 777 — campana de iTerm2/WezTerm. OSC 1337 (imágenes) se ignora.
  if (osc.startsWith('777;')) { flashBell(); return; }
}
function handleCSI(seq, cmd) {
  const p = seq.split(';').map(s => s === '' ? 0 : parseInt(s, 10));
  const n = (idx, def) => (p[idx] !== undefined && p[idx] !== 0 ? p[idx] : def);
  switch (cmd) {
    case 'm': {
      const codes = seq === '' ? [0] : seq.split(';').map(s => parseInt(s || '0', 10));
      let k = 0;
      while (k < codes.length) {
        const c = codes[k];
        if (c === 0) attrs = { ...defaultAttrs };
        else if (c === 1) attrs.bold = true;
        else if (c === 3) attrs.italic = true;
        else if (c === 4) attrs.underline = true;
        else if (c === 7) attrs.reverse = true;
        else if (c === 22) attrs.bold = false;
        else if (c === 23) attrs.italic = false;
        else if (c === 24) attrs.underline = false;
        else if (c === 27) attrs.reverse = false;
        else if (c >= 30 && c <= 37) attrs.fg = COLORS[c - 30];
        else if (c === 39) attrs.fg = null;
        else if (c >= 40 && c <= 47) attrs.bg = COLORS[c - 40];
        else if (c === 49) attrs.bg = null;
        else if (c >= 90 && c <= 97) attrs.fg = COLORS[c - 90 + 8];
        else if (c >= 100 && c <= 107) attrs.bg = COLORS[c - 100 + 8];
        else if (c === 38 || c === 48) {
          const mode = codes[k + 1];
          if (mode === 5) {
            const val = color256(codes[k + 2]);
            if (c === 38) attrs.fg = val; else attrs.bg = val;
            k += 2;
          } else if (mode === 2) {
            const rgb = 'rgb(' + codes[k + 2] + ',' + codes[k + 3] + ',' + codes[k + 4] + ')';
            if (c === 38) attrs.fg = rgb; else attrs.bg = rgb;
            k += 4;
          }
        }
        k++;
      }
      break;
    }
    case 'H': case 'f': cursorY = n(0, 1) - 1; cursorX = n(1, 1) - 1; break;
    case 'A': cursorY = Math.max(0, cursorY - n(0, 1)); break;
    case 'B': cursorY = Math.min(rows - 1, cursorY + n(0, 1)); break;
    case 'C': cursorX = Math.min(cols - 1, cursorX + n(0, 1)); break;
    case 'D': cursorX = Math.max(0, cursorX - n(0, 1)); break;
    case 'G': cursorX = n(0, 1) - 1; break;
    case 'J': {
      const mode = p[0] || 0;
      if (mode === 0) {
        for (let x = cursorX; x < cols; x++) cells[cursorY][x] = blank();
        for (let y = cursorY + 1; y < rows; y++) cells[y] = newRow();
      } else if (mode === 1) {
        for (let y = 0; y < cursorY; y++) cells[y] = newRow();
        for (let x = 0; x <= cursorX; x++) cells[cursorY][x] = blank();
      } else if (mode === 2 || mode === 3) initGrid();
      break;
    }
    case 'K': {
      const mode = p[0] || 0;
      if (mode === 0) for (let x = cursorX; x < cols; x++) cells[cursorY][x] = blank();
      else if (mode === 1) for (let x = 0; x <= cursorX; x++) cells[cursorY][x] = blank();
      else if (mode === 2) cells[cursorY] = newRow();
      break;
    }
    case 'q': { // DECSCUSR cursor style
      const s = p[0] || 0;
      cursorStyle = (s <= 1) ? 'block' : (s <= 3) ? 'underline' : (s <= 5) ? 'bar' : 'block';
      cursorBlink = (s === 0 || s === 1 || s === 3 || s === 5);
      break;
    }
    case 'h': case 'l': {
      for (const m of seq.split(';')) {
        if (!m.startsWith('?')) continue;
        if (cmd === 'h') decModes.add(m); else decModes.delete(m);
      }
      syncModes();
      break;
    }
    case 'r': break;
  }
}

function measure(force) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = Math.floor(w * dpr); canvas.height = Math.floor(h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.font = FONT_SIZE + 'px ' + FONT_FAMILY;
  charW = ctx.measureText('M').width || 7;
  charH = Math.ceil(FONT_SIZE * LINE_HEIGHT) + 2;
  const nc = Math.max(1, Math.floor(w / charW));
  const nr = Math.max(1, Math.floor(h / charH));
  if (nc !== cols || nr !== rows) {
    resizeGrid(nc, nr);
    vscode.postMessage({ t: 'resize', cols: nc, rows: nr });
  } else if (force) {
    // Los auxiliares ya existen: repetimos el tamaño para que el bridge
    // pueda aplicar adjust-pane-size con hermanos reales.
    vscode.postMessage({ t: 'resize', cols: nc, rows: nr });
  }
}

let selStart = null, selEnd = null, dragging = false;
let press = undefined;
function cellFromPoint(e) {
  const r = canvas.getBoundingClientRect();
  const clamp = (v, max) => Math.max(0, Math.min(Math.max(0, max - 1), Math.floor(v)));
  // Sin clamp, un arrastre hasta el margen inferior daba y === rows y la
  // selección lineal abarcaba toda la rejilla.
  return {
    x: clamp((e.clientX - r.left) / charW, cols),
    y: clamp((e.clientY - r.top) / charH, rows),
  };
}
function selectionEnds() {
  if (!selStart || !selEnd) return null;
  const a = selStart.y < selEnd.y || (selStart.y === selEnd.y && selStart.x <= selEnd.x)
    ? selStart : selEnd;
  const b = a === selStart ? selEnd : selStart;
  return { a, b };
}
function visibleRow(y) {
  if (viewOffset === 0) return cells[y];
  const total = scrollback.length + cells.length;
  const idx = total - rows - viewOffset + y;
  if (idx < scrollback.length) return scrollback[idx];
  return cells[idx - scrollback.length];
}
function hasSelection() { return !!(selStart && selEnd); }
function clearSelection() { selStart = null; selEnd = null; draw(); }
function inSelection(x, y) {
  const ends = selectionEnds();
  if (!ends) return false;
  const { a, b } = ends;
  if (y < a.y || y > b.y) return false;
  if (x < 0 || x >= cols) return false;
  if (y === a.y && y === b.y) return x >= a.x && x <= b.x;
  if (y === a.y) return x >= a.x && x <= cols - 1;
  if (y === b.y) return x >= 0 && x <= b.x;
  return x >= 0 && x <= cols - 1;
}
function selectedText() {
  const ends = selectionEnds();
  if (!ends) return '';
  const { a, b } = ends;
  let out = '';
  for (let y = a.y; y <= b.y; y++) {
    const row = visibleRow(y);
    const from = y === a.y ? a.x : 0;
    const to = y === b.y ? b.x : cols - 1;
    for (let x = from; x <= to; x++) out += (row && row[x] && row[x].ch) || ' ';
    if (y < b.y) out += '\\n';
  }
  return out;
}

const searchbar = document.getElementById('searchbar');
const searchInput = document.getElementById('searchInput');
const searchCount = document.getElementById('searchCount');

function runSearch(q) {
  searchQuery = q;
  searchMatches = [];
  if (!q) { searchCount.textContent = ''; draw(); return; }
  const needle = q.toLowerCase();
  const total = scrollback.length + cells.length;
  for (let y = 0; y < total; y++) {
    const row = y < scrollback.length ? scrollback[y] : cells[y - scrollback.length];
    if (!row) continue;
    const text = row.map(c => (c && c.ch) || ' ').join('').toLowerCase();
    let from = 0;
    for (;;) {
      const at = text.indexOf(needle, from);
      if (at < 0) break;
      searchMatches.push({ row: y, x: at, len: needle.length });
      from = at + Math.max(1, needle.length);
    }
  }
  searchIndex = 0;
  gotoMatch();
}
function gotoMatch() {
  if (!searchMatches.length) { searchCount.textContent = '0/0'; draw(); return; }
  const m = searchMatches[searchIndex];
  const total = scrollback.length + cells.length;
  const maxOffset = Math.max(0, total - rows);
  viewOffset = Math.max(0, Math.min(maxOffset, total - rows - m.row + Math.floor(rows / 2)));
  searchCount.textContent = (searchIndex + 1) + '/' + searchMatches.length;
  draw();
}
function closeSearch() {
  searchbar.style.display = 'none';
  searchQuery = ''; searchMatches = []; searchIndex = 0;
  searchCount.textContent = '';
  input.focus(); draw();
}
searchInput.addEventListener('input', () => runSearch(searchInput.value));
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeSearch(); e.preventDefault(); return; }
  if (e.key === 'Enter' && searchMatches.length) {
    searchIndex = (searchIndex + (e.shiftKey ? -1 : 1) + searchMatches.length) % searchMatches.length;
    gotoMatch(); e.preventDefault();
  }
});

function draw2D() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  ctx.fillStyle = BG; ctx.fillRect(0, 0, w, h);
  ctx.textBaseline = 'top';
  for (let y = 0; y < rows; y++) {
    const row = visibleRow(y);
    if (!row) continue;
    for (let x = 0; x < cols; x++) {
      const cell = row[x];
      if (!cell) continue;
      const selected = inSelection(x, y);
      let fg = cell.fg || FG, bg = cell.bg || BG;
      if (cell.reverse) { const t = fg; fg = bg; bg = t; }
      if (selected) bg = SEL_BG;
      if (bg !== BG) { ctx.fillStyle = bg; ctx.fillRect(x * charW, y * charH, charW, charH); }
      if (!cell.ch || cell.ch === ' ') continue;
      ctx.font = (cell.bold ? 'bold ' : '') + (cell.italic ? 'italic ' : '') + FONT_SIZE + 'px ' + FONT_FAMILY;
      ctx.fillStyle = fg;
      ctx.fillText(cell.ch, x * charW, y * charH);
      if (cell.underline || cell.link) {
        ctx.fillStyle = cell.link || fg;
        ctx.fillRect(x * charW, y * charH + charH - 2, charW, 1);
      }
    }
  }
  if (viewOffset === 0 && cursorVisible && cursorBlink && blinkOn && cursorY >= 0 && cursorY < rows) {
    const cell = cells[cursorY] && cells[cursorY][cursorX];
    const fg = (cell && cell.fg) || FG;
    if (cursorStyle === 'block') {
      ctx.fillStyle = CURSOR_BG;
      ctx.fillRect(cursorX * charW, cursorY * charH, charW, charH);
      ctx.fillStyle = CURSOR_FG;
      ctx.font = FONT_SIZE + 'px ' + FONT_FAMILY;
      ctx.fillText((cell && cell.ch) || ' ', cursorX * charW, cursorY * charH);
    } else if (cursorStyle === 'underline') {
      ctx.fillStyle = CURSOR_BG; ctx.fillRect(cursorX * charW, cursorY * charH + charH - 2, charW, 2);
    } else {
      ctx.fillStyle = CURSOR_BG; ctx.fillRect(cursorX * charW, cursorY * charH, 2, charH);
    }
    void fg;
  }
  if (viewOffset > 0) {
    ctx.fillStyle = '#f9e2af';
    ctx.font = '11px ' + FONT_FAMILY;
    ctx.fillText('scrollback: -' + viewOffset + '  (scroll down / Esc to return)', 8, h - 18);
  }
  if (searchMatches.length) {
    const total = scrollback.length + cells.length;
    for (let k = 0; k < searchMatches.length; k++) {
      const m = searchMatches[k];
      const y = m.row - (total - rows - viewOffset);
      if (y < 0 || y >= rows) continue;
      ctx.strokeStyle = k === searchIndex ? '#f38ba8' : '#f9e2af';
      ctx.lineWidth = 1;
      ctx.strokeRect(m.x * charW + 0.5, y * charH + 0.5, m.len * charW - 1, charH - 1);
    }
  }
  if (bellUntil > Date.now()) {
    ctx.strokeStyle = '#f38ba8'; ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, w - 2, h - 2);
  }
}

function draw() { if (gl) drawGL(); else draw2D(); }

// Blink loop
setInterval(() => {
  blinkOn = !blinkOn;
  if (viewOffset === 0) draw();
}, 530);

window.addEventListener('resize', () => { measure(); draw(); });
new ResizeObserver(() => { measure(); draw(); }).observe(canvas);

canvas.addEventListener('wheel', (e) => {
  const p = cellFromPoint(e);
  if (mouseSgr && !e.shiftKey) {
    sendMouse(e.deltaY < 0 ? 64 : 65, p.x + 1, p.y + 1, false, e, false);
    e.preventDefault();
    return;
  }
  const max = Math.max(0, scrollback.length);
  viewOffset = Math.min(max, Math.max(0, viewOffset + (e.deltaY < 0 ? 3 : -3)));
  e.preventDefault(); draw();
}, { passive: false });

canvas.addEventListener('mousedown', (e) => {
  if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
  const p = cellFromPoint(e);
  const forward = mouseSgr && !e.shiftKey;
  if (forward) sendMouse(e.button, p.x + 1, p.y + 1, false, e, false);
  // Sin este focus, Ctrl+Shift+C se lo come VS Code y nunca llega al copiar.
  input.focus();
  e.preventDefault();
  if (e.button !== 0) return;
  selStart = p; selEnd = p; dragging = true;
  press = { start: p, forwarded: forward, moved: false };
  draw();
});
canvas.addEventListener('mousemove', (e) => {
  const p = cellFromPoint(e);
  if (press && !press.moved && (p.x !== press.start.x || p.y !== press.start.y)) {
    press.moved = true;
    if (press.forwarded) {
      // La TUI ya vio el press; le devolvemos el release y pasamos a seleccionar.
      // Así un clic sigue llegando a OpenCode pero un arrastre sombrea texto.
      sendMouse(0, press.start.x + 1, press.start.y + 1, false, e, true);
      press.forwarded = false;
    }
  }
  if (press && !press.forwarded) {
    if (dragging) { selEnd = p; draw(); }
  } else if (mouseSgr && !e.shiftKey) {
    const held = (e.buttons & 1) ? 0 : (e.buttons & 2) ? 1 : (e.buttons & 4) ? 2 : undefined;
    if ((held !== undefined && mouseMotion) || (held === undefined && mouseAny)) {
      const key = p.x + ',' + p.y + ',' + (held === undefined ? 'n' : held);
      if (key !== lastMouseKey) {
        lastMouseKey = key;
        sendMouse(held ?? 0, p.x + 1, p.y + 1, true, e, false);
      }
    }
  }
  const row = visibleRow(p.y);
  const cell = row && row[p.x];
  canvas.style.cursor = (cell && cell.link && !mouseSgr) ? 'pointer' : 'text';
});
canvas.addEventListener('mouseup', (e) => {
  if (press && press.forwarded) {
    const p = cellFromPoint(e);
    sendMouse(e.button, p.x + 1, p.y + 1, false, e, true);
    clearSelection();
  }
  press = undefined;
  dragging = false;
  lastMouseKey = '';
});
window.addEventListener('mouseup', () => { dragging = false; press = undefined; });
canvas.addEventListener('click', (e) => {
  if (hasSelection()) { input.focus(); return; }
  const p = cellFromPoint(e);
  const row = visibleRow(p.y);
  const cell = row && row[p.x];
  if (cell && cell.link && !mouseSgr) { vscode.postMessage({ t: 'openLink', url: cell.link }); return; }
  input.focus();
});
canvas.addEventListener('dblclick', (e) => {
  const p = cellFromPoint(e);
  selStart = { x: 0, y: p.y }; selEnd = { x: cols - 1, y: p.y }; draw();
});
// Respaldo: si VS Code entrega la tecla como evento copy en vez de keydown.
window.addEventListener('copy', (e) => {
  if (!hasSelection()) return; // sin selección, Ctrl+C debe llegar al programa
  const text = selectedText();
  if (!text) return;
  e.preventDefault();
  try { e.clipboardData && e.clipboardData.setData('text/plain', text); } catch (_) {}
  vscode.postMessage({ t: 'clipboard', text });
  clearSelection();
});

const keyMapOk = true; void keyMapOk;
input.addEventListener('paste', (e) => {
  const text = (e.clipboardData && e.clipboardData.getData('text')) || '';
  e.preventDefault();
  input.value = '';
  if (text) {
    viewOffset = 0;
    const data = bracketedPaste ? '\\x1b[200~' + text + '\\x1b[201~' : text;
    sendInput(data);
  }
});
input.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'f') {
    searchbar.style.display = 'flex';
    searchInput.focus(); searchInput.select();
    e.preventDefault(); return;
  }
  if (e.key === 'F3') {
    if (!searchMatches.length) return;
    searchIndex = (searchIndex + (e.shiftKey ? -1 : 1) + searchMatches.length) % searchMatches.length;
    gotoMatch(); e.preventDefault(); return;
  }
  const keyLower = e.key.toLowerCase();
  const copyShortcut = e.ctrlKey && (
    (e.shiftKey && keyLower === 'c') || keyLower === 'insert' ||
    (!e.shiftKey && keyLower === 'c' && hasSelection())
  );
  if (copyShortcut) {
    if (hasSelection()) {
      vscode.postMessage({ t: 'clipboard', text: selectedText() });
      clearSelection();
    }
    e.preventDefault(); return;
  }
  if (e.metaKey) return;

  let data = '';
  const mod = modifierBits(e);
  const csi = (body, final) => '\\x1b[' + body + final;
  const numbered = (n) => '\\x1b[' + n + ';' + mod + '~';

  if (e.key === 'Escape') {
    if (viewOffset > 0) { viewOffset = 0; draw(); e.preventDefault(); input.value = ''; return; }
    if (selStart || selEnd) { selStart = null; selEnd = null; draw(); e.preventDefault(); return; }
    data = '\\x1b';
  }
  else if (e.key === 'Enter') data = e.altKey ? '\\x1b\\r' : '\\r';
  else if (e.key === 'Backspace') data = e.altKey ? '\\x1b\\x7f' : '\\x7f';
  else if (e.key === 'Tab') data = e.shiftKey ? '\\x1b[Z' : '\\t';
  else if (/^F([1-9]|1[0-2])$/.test(e.key)) {
    const f = Number(e.key.slice(1));
    const first = ['OP', 'OQ', 'OR', 'OS'];
    data = f <= 4 ? '\\x1b' + first[f - 1]
      : numbered(f === 5 ? 15 : f === 6 ? 17 : f === 7 ? 18 : f === 8 ? 19
        : f === 9 ? 20 : f === 10 ? 21 : f === 11 ? 23 : 24);
  }
  else if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    const f = { ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D' }[e.key];
    data = mod === 1 ? '\\x1b[' + f : csi('1;' + mod, f);
  }
  else if (e.key === 'Home') data = mod === 1 ? '\\x1b[H' : csi('1;' + mod, 'H');
  else if (e.key === 'End') data = mod === 1 ? '\\x1b[F' : csi('1;' + mod, 'F');
  else if (e.key === 'Insert') data = numbered(2);
  else if (e.key === 'Delete') data = numbered(3);
  else if (e.key === 'PageUp') data = mod === 1 ? '\\x1b[5~' : numbered(5);
  else if (e.key === 'PageDown') data = mod === 1 ? '\\x1b[6~' : numbered(6);
  else if (e.ctrlKey && e.key.length === 1) {
    const k = e.key;
    if (k === ' ') data = '\\x00';
    else if (/[a-z]/i.test(k)) data = String.fromCharCode(k.toUpperCase().charCodeAt(0) - 64);
    else data = k;
    if (e.altKey) data = '\\x1b' + data;
  }
  else if (e.altKey && e.key.length === 1) data = '\\x1b' + e.key;
  else if (e.key.length === 1 && !e.ctrlKey) data = e.key;

  if (data) {
    viewOffset = 0;
    sendInput(data);
    e.preventDefault(); input.value = '';
  }
});

window.addEventListener('message', (e) => {
  const msg = e.data;
  if (msg.t === 'ready') {
    decModes.clear(); syncModes();
    // El scrollback se pide al mux; el core WASM solo guarda la pantalla viva.
    vscode.postMessage({ t: 'scrollback', from: -MAX_SCROLLBACK, to: -1 });
  }
  else if (msg.t === 'clipboardData' && typeof msg.text === 'string') {
    // Respuesta a OSC 52;c;? — el programa espera el portapapeles codificado.
    const bytes = new TextEncoder().encode(msg.text);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    sendInput('\\x1b]52;c;' + btoa(bin) + '\\x1b\\\\');
  }
  else if (msg.t === 'resizeNow') {
    measure(true);
  }
  else if (msg.t === 'write') {
    const now = performance.now();
    if (lastWriteAt) snapMs = snapMs ? snapMs * 0.8 + (now - lastWriteAt) * 0.2 : now - lastWriteAt;
    lastWriteAt = now;
    const data = msg.data.replace(/\\r?\\n$/, '');
    initGrid();
    attrs = { ...defaultAttrs };
    // El parser TS sigue aportando los OSC 8 (links); la historia la trae
    // el bridge, así que no se confirman filas desde la instantánea.
    parse(data, false);
    if (wasm) {
      try {
        applyWasm(data);
      } catch (e) {
        wasm = null;
        if (statusEl) statusEl.textContent = coreStatus();
      }
    }
    if (viewOffset > 0) viewOffset = Math.min(viewOffset, scrollback.length);
  } else if (msg.t === 'scrollback' && typeof msg.data === 'string') {
    applyScrollback(msg.data);
  } else if (msg.t === 'error') {
    // No inyectar el error en el pane: sería texto escrito en el shell.
    if (statusEl) statusEl.textContent = 'error: ' + msg.message;
  }
  draw();
  // VS Code puede devolver el foco al contenedor al entregar mensajes; sin el
  // input oculto enfocado, Ctrl+C no dispara keydown y parece "no hacer nada".
  if (document.activeElement !== searchInput) input.focus();
});

measure();
initGrid();
draw();
vscode.postMessage({ t: 'start', cols, rows });
vscode.postMessage({ t: 'renderer', value: gl ? 'webgl2' : 'canvas2d' });
input.focus();
</script>
</body>
</html>`;
}
