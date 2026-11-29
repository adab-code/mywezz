# WezTerm Pane para VS Code

Dos formas de usar sesiones reales de WezTerm dentro de VS Code, sin ventana externa.

## Integración «como Git» en la UI

- **Perfil `WezTerm (mux)`** en el desplegable del panel TERMINAL: botón `+` →
  «WezTerm (mux)», o «Terminal: Create New Terminal (With Profile)». Sale con
  icono de terminal y usa el mismo pane real del mux que `Ctrl+Alt+W`.
- **Icono «WezTerm» en la barra de actividad** (como Source Control), con la
  vista «Panes del mux»: lista de panes vivos con `cwd`, botones para abrir en
  TERMINAL, abrir en Canvas, crear uno nuevo y matar el pane. Se actualiza al
  abrir la vista y con el botón Refresh.

## 1. Panel TERMINAL (`Pseudoterminal`)

- `Ctrl+Alt+W` — nuevo pane de WezTerm en el panel TERMINAL
- `Ctrl+Alt+Shift+W` — enganchar al último pane (incluye el scrollback histórico)
- Paleta: «WezTerm Pane: New» / «Attach»

El pane vive en el mux real de WezTerm: usa tu `wezterm.lua` para shell, entorno y persistencia.
VS Code usa xterm.js para pintar el stream ANSI (con el tema del terminal de VS Code).

**TUI de pantalla completa (OpenCode, nvim, htop):** el bridge entrega
instantáneas completas del pane; el adaptador convierte cada instantánea en una
rejilla y escribe **solo las celdas cambiadas** con posicionamiento absoluto
(`src/screen.ts`). No se borra la pantalla, no se introducen CR/LF y el cursor
se guarda y restaura, así que los cuadros y bordes no se rompen. Se verifica con
ligaduras/colores extendidos de WezTerm (`38:2::r:g:b`).
Los keybindings/leader de la GUI de WezTerm **no** se disparan desde la CLI; se envían
secuencias de teclado directas al pane.

**Redimensionado del panel:** al estirar o acortar el panel TERMINAL,
`setDimensions` ajusta la ventana del mux a las nuevas columnas/filas
(`src/resize.ts`). WezTerm redimensiona sus panes con la ventana, así que no hay
panes auxiliares: se mide la ventana, se calculan los píxeles objetivo y se
corrige en bucle hasta que `cli list` devuelve exactamente `cols x rows`. La
ventana del mux queda **visible pero fuera de pantalla y sin activar**: si se
oculta, WezTerm deja de renderizar y `get-text --escapes` devuelve una pantalla
en blanco. El ajuste tiene debounce para no saturar la CLI al arrastrar el panel.
Si el panel pide más filas de las que caben en la ventana, WezTerm se queda en el
máximo disponible (con la fuente actual, 38) para no romper el TUI; el ajuste
sí es exacto mientras la altura pedida esté dentro de ese límite.

## 2. WezTerm Canvas (`WebviewPanel`) — nivel 2

- `Ctrl+Alt+C` — abre «WezTerm (Canvas)» como pestaña del editor (nuevo pane)
- `Ctrl+Alt+Shift+C` — engancha el Canvas a un pane existente (lista del mux)
- Paleta: «WezTerm Pane: Open Canvas» / «Attach Canvas to pane»

Renderer propio en `<canvas>` que pinta las celdas del pane real del mux con:

- **Paleta, fuente, tamaño y scrollback leídos de `~/.config/wezterm/wezterm.lua`** (`src/config.ts`; si no se puede analizar se usa Catppuccin Mocha por defecto)
- **Truecolor** (`38;2;r;g;b`), **256 colores** (`38;5;n`) y colores ANSI brillantes
- Negrita, cursiva, subrayado, video inverso
- Cursor configurable por DECSCUSR (`\x1b[q`): bloque, subrayado o barra, con parpadeo
- **Scrollback real del mux** con rueda del ratón (hasta 20 000 líneas, como tu config): se pide con `get-text --start-line/-end-line` al abrir el Canvas, porque el core WASM solo mantiene la pantalla viva
- **Selección** con arrastre, doble clic para seleccionar línea y `Ctrl+C` para copiar
- **Bracketed paste** (`ESC[200~…ESC[201~`) cuando el programa lo activa con `?2004h`
- **OSC 52** bidireccional: `ESC]52;c;<base64>ESC\\` copia al portapapeles y `ESC]52;c;?ESC\\` lo lee
- **Ratón SGR 1006**: clics, rueda y movimiento (`?1006h`, `?1002h`, `?1003h`) para vim/tmux/less
- **Hipervínculos OSC 8** abribles con clic
- **Teclado completo**: `Shift+Tab`, `Insert`, `Delete`, F1–F12, `Ctrl/Alt/Shift+flechas`,
  `Ctrl+Home/End`, `Alt+letra`, `Ctrl+espacio`, `Ctrl+\\`, composición IME
- **Título de pestaña** vía OSC 0/1/2 y **campana** visual con `BEL`/OSC 777
- **Búsqueda en scrollback** con `Ctrl+Shift+F` (`F3` siguiente, `Shift+F3` anterior)
- Copia de selección con `Ctrl+Shift+C` / `Ctrl+Insert`; `Ctrl+C` siempre llega al programa

## Núcleo real de WezTerm en el Canvas

El Canvas alimenta el crate **`wezterm-term`** compilado a WebAssembly
(`wasm-pkg/`). Ese módulo procesa el stream ANSI con el parser y la máquina de
estados reales de WezTerm y expone celdas, atributos y cursor. La insignia
superior derecha indica `WezTerm core (WASM) · WebGL2` cuando está activo,
`renderer compatible · WebGL2` con el parser TypeScript, o `Canvas 2D` si el
webview no ofrece WebGL2.

La **sesión** siempre es un pane auténtico del mux de WezTerm. El dibujo se
hace en la **GPU con WebGL2**: un atlas de glifos e instancias de quads
(`drawArraysInstanced`) pintan las celdas que entrega el core; Canvas 2D queda
solo como fallback. Verificado en el webview de VS Code con `readPixels`: el
píxel central devuelve `30,30,46,255` (= `#1e1e2e`, el fondo de la config).

El backend GPU propio de `wezterm-gui` (shaders nativos OpenGL) **no** puede
ejecutarse dentro de un webview sin una ventana nativa o un fork de VS Code;
esto es lo más cercano que se puede lograr dentro del editor. No se desactivó
ninguna protección de Windows: la compilación se hace en Docker.

## Bridge

`bridge/wezterm-bridge.exe` (Rust) habla con `wezterm.exe cli --prefer-mux`:

- `spawn` → id de pane
- `get-text --escapes` → snapshot ANSI completo (sondeo). Se recortan los saltos finales para no desplazar la rejilla y se conservan los espacios iniciales
- `get-text --start-line/-end-line` → scrollback histórico para el Canvas
- `send-text` → teclado
- `adjust-pane-size` → resize direccional (calcula el delta y corrige el signo según el lado del split)
- `kill-pane` → limpieza

> Nota: WezTerm `20240203-110809` no expone un subcomando CLI para fijar
> `cols`/`rows` absolutos. El resize funciona en panes con hermanos (probado de
> 40x24 a 60x24); un pane único no puede cambiar de tamaño desde la CLI.

### Socket del mux (tras reiniciar)

La extensión no se fía de que exista `~/.local/share/wezterm/sock`: comprueba
con `cli list` qué socket responde, en este orden: el que funcionó antes, el que
VS Code heredó del GUI, el socket por defecto y cualquier `gui-sock-<pid>`.
Si ninguno responde, la CLI levanta el mux por defecto. Funciona tanto si VS Code
se abrió desde WezTerm como desde el escritorio. Para diagnosticar la elección,
define `WEZTERM_PANE_DEBUG=1` antes de abrir el panel (los mensajes van al log
del host de extensiones).

## Ajustes

- `weztermPane.weztermExe` — ruta a `wezterm.exe`
- `weztermPane.bridgeExe` — bridge alternativo (opcional)
- `weztermPane.pollMs` — intervalo de refresco ANSI (por defecto 30)

## Recompilar

```powershell
cd "$env:USERPROFILE\.vscode\extensions\local.wezterm-pane-0.1.0"
npm run compile
npm run build:bridge
```

Verificación rápida (compila y valida la sintaxis del HTML del webview):

```powershell
npm test
```

> No recompiles el bridge en Windows si no es necesario: Smart App Control
> bloquea los ejecutables recién compilados. La lógica nueva se hace desde
> Node con `wezterm.exe cli`.

Para regenerar el núcleo WASM (requiere Docker):

```powershell
$ctx = "$env:USERPROFILE\.vscode\extensions\local.wezterm-pane-0.1.0\wasm-src"

# Solo si aún no existe la imagen con wasm-bindgen 0.2.130:
docker build -t wezterm-bindgen:latest -f "$ctx\Dockerfile.bindgen" $ctx

# Compila wezterm-term a wasm32 (target/ se conserva en el host):
docker run --rm -v "${ctx}:/build" rust:1.100 sh /build/build.sh

# Genera el glue JS y cópialo a la extensión:
docker run --rm -v "${ctx}:/work" -w /work wezterm-bindgen:latest `
  wasm-bindgen --target web --out-dir /work/wasm-pkg `
  /work/wasm-crate/target/wasm32-unknown-unknown/release/wezterm_wasm.wasm
Copy-Item "$ctx\wasm-pkg\*" "$env:USERPROFILE\.vscode\extensions\local.wezterm-pane-0.1.0\wasm-pkg\" -Force
```

Tras instalar/actualizar: **Developer: Reload Window**.

## Respaldo en GitHub

Se versiona la extensión completa (código TS, JS compilado, bridge y su
binario, `wasm-pkg/` y los archivos parcheados del core en `wasm-src/`). El
árbol completo de WezTerm `20240203-110809-5046fc22` no se incluye: para
reconstruir el WASM, descarga ese checkout, copia encima los archivos de
`wasm-src/` (crate `wasm-crate/` incluido) y ejecuta los comandos Docker de
arriba.

# mywezz
