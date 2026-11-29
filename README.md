# WezTerm Pane para VS Code

Dos formas de usar sesiones reales de WezTerm dentro de VS Code, sin ventana externa.

## Instalación

```powershell
code --install-extension wezterm-pane-0.1.1.vsix --force
```

El VSIX incluye solo lo necesario (1,4 MB): JS compilado, `wezterm-bridge.exe`
y el core WASM. No incluye el árbol de fuentes de WezTerm (719 MB). Tras
recargar VS Code, el perfil «WezTerm (mux)» aparece en el desplegable del
panel TERMINAL, igual que aparece Git Bash al instalar Git. Requiere WezTerm
instalado con el instalador oficial (`wezterm.exe` y `wezterm-mux-server.exe`).

## Integración «como Git» en la UI

- **Perfil `WezTerm (mux)`** en el desplegable del panel TERMINAL: botón `+` →
  «WezTerm (mux)», o «Terminal: Create New Terminal (With Profile)». Sale con
  icono de terminal y usa el mismo pane real del mux que `Ctrl+Alt+W`.
- **Icono «WezTerm» en la barra de actividad** (como Source Control), con la
  vista «Panes del mux»: lista de panes vivos con `cwd`, botones para abrir en
  TERMINAL, abrir en Canvas, crear uno nuevo y matar el pane. El botón «Limpiar panes huérfanos» de la cabecera abre un selector y cierra solo los panes que elijas, nunca el pane 0 que sostiene el mux. Se actualiza al
  abrir la vista y con el botón Refresh.

## 1. Panel TERMINAL (`Pseudoterminal`)

- `Ctrl+Alt+W` — nuevo pane de WezTerm en el panel TERMINAL
- `Ctrl+Alt+Shift+W` — enganchar al último pane (incluye el scrollback histórico)
- Paleta: «WezTerm Pane: New» / «Attach»

El pane vive en el mux real de WezTerm: usa tu `wezterm.lua` para shell, entorno y persistencia.
VS Code usa xterm.js para pintar el stream ANSI (con el tema del terminal de VS Code).

### Selección, copia, pegado y ratón en este perfil

- **Copiar selección:** `Ctrl+C`, `Ctrl+Shift+C` o `Ctrl+Insert` copian la
  selección del adaptador (comando `weztermPane.copySelection`). Sin selección,
  `Ctrl+C` envía `0x03` al programa y no copia. En macOS, `Cmd+C` copia.
- **Pegar:** `Ctrl+Shift+V` o `Shift+Insert`. Ambos se han añadido explícitamente
  en `contributes.keybindings` y a `terminal.integrated.commandsToSkipShell` para
  que no lleguen al shell. Verificado con eventos reales: texto literal entra en
  OpenCode con bracketed paste.
- **Seleccionar con el ratón:** arrastrar, doble clic (palabra) o triple clic
  (toda la fila/cuadro) sobre el panel TERMINAL. El sombreado lo dibuja el
  adaptador directamente en el stream ANSI (`#585b70`), y `Ctrl+C`,
  `Ctrl+Shift+C` y `Ctrl+Insert` copian esa selección con
  `weztermPane.copySelection`. Así funciona aunque xterm.js haya quedado en
  modo ratón del TUI (`?1003h`) por una sesión anterior: el resaltado ya no
  depende de la selección nativa del terminal. Un clic simple sí se entrega a
  OpenCode para sus botones; los clics 2.º y 3.º se reservan para seleccionar.
  Durante el arrastre no se envían reportes al TUI, para que OpenCode no
  redibuje y borre el sombreado. El resaltado se recorta al contenido de la
  caja: ni el borde `┃` ni las líneas de fondo quedan sombreadas, y un arrastre
  horizontal no se extiende a la fila de abajo. `Shift+flechas` sigue
  funcionando también. Al copiar aparece un aviso `Copiado` en verde durante
  1,2 s, y el diff no mueve el caret: lo envuelve en `\x1b[s … \x1b[u` para
  que xterm.js conserve la posición que le damos. Esa posición se lee de
  `wezterm cli list --format json` (`cursor_x`/`cursor_y`/`cursor_visibility`),
  así que el caret parpadea exactamente donde escribe OpenCode y también en un
  shell normal. Para que VS Code lo parpadee hay que dejar
  `terminal.integrated.cursorBlinking: true` en `settings.json`. La barra
  superior de pestañas se reserva íntegramente al TUI: clic simple, doble y
  triple llegan siempre a OpenCode.
- **Resaltado al pasar el cursor (hover) y clics dentro de OpenCode:** lo
  proporciona el puente de ratón de esta extensión. Se comprobó con
  instrumentación que VS Code **no entrega ningún evento de ratón** al
  `Pseudoterminal` (ni movimientos ni clics), aunque OpenCode active `?1003h`.
  Por eso `src/mouse.ts` instala un hook de Windows mientras VS Code está al
  frente y escribe reportes SGR 1006 (`ESC[<35;col;filaM`, clics y rueda)
  directamente en el pane del mux. `scripts/term-rect.ps1` obtiene el rectángulo
  exacto del viewport leyendo el elemento `xterm-screen` del árbol de UI
  Automation de Windows (en píxeles físicos, igual que el hook); la extensión
  activa automáticamente `editor.accessibilitySupport: "on"` para que xterm.js
  publique ese elemento. Si UIA no estuviera disponible, hay un respaldo por
  color. El resultado es el mismo resaltado que en la GUI real de WezTerm, sin
  ventana externa ni fork de VS Code.

**TUI de pantalla completa (OpenCode, nvim, htop):** el bridge entrega
instantáneas completas del pane; el adaptador convierte cada instantánea en una
rejilla y escribe **solo las celdas cambiadas** con posicionamiento absoluto
(`src/screen.ts`). No se borra la pantalla, no se introducen CR/LF y el cursor
se guarda y restaura, así que los cuadros y bordes no se rompen. Se verifica con
ligaduras/colores extendidos de WezTerm (`38:2::r:g:b`).
Los keybindings/leader de la GUI de WezTerm **no** se disparan desde la CLI; se envían
secuencias de teclado directas al pane.

**Redimensionado del panel:** el pane vive en un mux **propio y headless** de la
extensión (`wezterm-mux-server.exe`, sin GUI). Al estirar o acortar el panel
TERMINAL, `setDimensions` envía `resize` al bridge, que usa dos panes auxiliares
de 1 celda y `adjust-pane-size` para fijar exactamente `cols x rows`
(`src/resize.ts`). La rejilla del mux es de **600x240 celdas**, así que no hay
límite de 38 filas: se ha verificado `100x30`, `173x36`, `88x40`, `200x100`,
`598x238`, `40x200` y, dentro de VS Code con OpenCode abierto, `80x30 → 127x43 →
71x43 → 127x19 → 71x43`. El ajuste tiene debounce para no saturar la CLI al
arrastrar el panel.

Cerrar la ventana gráfica de WezTerm del usuario ya no afecta al panel: la GUI
usa `gui-sock-<pid>`, mientras que la extensión usa su propio `mywezz.sock`. No
se mueve ni se oculta ninguna ventana.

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
- **Selección** con arrastre y doble clic para seleccionar línea. Arrastrar siempre resalta/copia aunque OpenCode haya activado el ratón: el clic sigue llegando a la TUI, pero en cuanto te mueves una celda se cancela ese clic y empieza la selección. El resaltado queda acotado a la rejilla y a las celdas seleccionadas.
- **Bracketed paste** (`ESC[200~…ESC[201~`) cuando el programa lo activa con `?2004h`
- **OSC 52** bidireccional: `ESC]52;c;<base64>ESC\\` copia al portapapeles y `ESC]52;c;?ESC\\` lo lee
- **Ratón SGR 1006**: clics, rueda y movimiento (`?1006h`, `?1002h`, `?1003h`) para vim/tmux/less
- **Hipervínculos OSC 8** abribles con clic
- **Teclado completo**: `Shift+Tab`, `Insert`, `Delete`, F1–F12, `Ctrl/Alt/Shift+flechas`,
  `Ctrl+Home/End`, `Alt+letra`, `Ctrl+espacio`, `Ctrl+\\`, composición IME
- **Título de pestaña** vía OSC 0/1/2 y **campana** visual con `BEL`/OSC 777
- **Búsqueda en scrollback** con `Ctrl+Shift+F` (`F3` siguiente, `Shift+F3` anterior)
- Copia de selección con `Ctrl+C` / `Ctrl+Shift+C` / `Ctrl+Insert` cuando hay selección; sin selección, `Ctrl+C` envía `0x03` al programa (cancelación en TUI como OpenCode/nvim). En Windows, un proceso nativo lanzado bajo ConPTY puede ignorar ese byte; es una limitación del propio WezTerm/ConPTY, no del enlace: el byte se verifica con `npm run test:input` (13/13).

## Núcleo real de WezTerm en el Canvas

El Canvas alimenta el crate **`wezterm-term`** compilado a WebAssembly
(`wasm-pkg/`). Ese módulo procesa el stream ANSI con el parser y la máquina de
estados reales de WezTerm y expone celdas, atributos y cursor. La insignia
superior derecha indica `WezTerm core (WASM) · WebGL2` cuando está activo,
`renderer compatible · WebGL2` con el parser TypeScript, o `Canvas 2D` si el
webview no ofrece WebGL2.

La **sesión** siempre es un pane auténtico del mux de WezTerm. El dibujo se
hace en la **GPU con WebGL2**: un atlas de glifos e instancias de quads
(`drawArraysInstanced`) pintan las celdas que entrega el core; cada atributo
por instancia usa `vertexAttribDivisor(loc, 1)` —sin él, los quads consumen
celdas distintas por vértice y ni el texto ni el resaltado de selección se
pintan bien—; Canvas 2D queda solo como fallback. Verificado en el webview de
VS Code con `readPixels`: el fondo devuelve `30,30,46,255` y una celda
seleccionada `#585b70`, sin pintar filas fuera de la rejilla.

El backend GPU propio de `wezterm-gui` (shaders nativos OpenGL) **no** puede
ejecutarse dentro de un webview sin una ventana nativa o un fork de VS Code;
esto es lo más cercano que se puede lograr dentro del editor. No se desactivó
ninguna protección de Windows: la compilación se hace en Docker.

## Bridge

`bridge/wezterm-bridge.exe` (Rust) habla con `wezterm.exe cli --prefer-mux`:

- `spawn` → id de pane
- `get-text --escapes` → snapshot ANSI completo (sondeo). Se recortan los saltos finales para no desplazar la rejilla y se conservan los espacios iniciales
- `get-text --start-line/-end-line` → scrollback histórico para el Canvas
- `send-text` → teclado (solo fallback)
- `adjust-pane-size` → resize direccional (calcula el delta y corrige el signo según el lado del split)
- `kill-pane` → limpieza

### Enlace persistente al mux (sin proceso por tecla)

`src/muxlink.ts` mantiene una única conexión a `wezterm cli proxy` y habla el
protocolo del mux directamente:

- `WriteToPane` (PDU 9) envía el teclado por el socket, sin lanzar
  `wezterm.exe cli send-text` por cada tecla.
- Las notificaciones `GetPaneRenderChangesResponse` (PDU 25) disparan una
  instantánea `get-text --escapes` cuando el pane cambia, con coalescencia de
  8 ms. El bridge queda como respaldo y un watchdog garantiza el primer
  repintado y la recuperación si el proxy muere: **no hay un `get-text` por
  frame**. El watchdog espera 2 s cuando el enlace está vivo (antes podía
  lanzar un proceso de ~500 ms cada 30 ms con el pane en reposo).
  El proxy fuerza `WEZTERM_UNIX_SOCKET` al socket privado `mywezz.sock` y
  borra `WEZTERM_PANE`: si heredaba el `gui-sock-*` de la GUI, escribía las
  teclas en otro mux y `Ctrl+C` parecía no hacer nada.
  El fallback por CLI usa `send-text --no-paste`, para que OpenCode y
  nvim reciban las teclas como teclas y no como un pegado invisible.
- El enlace se abre antes que el bridge y las teclas tecleadas antes de recibir
  `ready` se encolan: no se pierde lo primero que escribes al abrir el perfil.
- `ready` significa que el proceso proxy existe, no que ha llegado un frame. Un
  pane en reposo sigue usando el socket; si se declara muerto al no recibir
  datos, cada tecla cae en un `send-text` nuevo y los controles se retrasan.
- Todos los controles C0 (`0x00-0x1f`, `0x7f`) se envían de inmediato; el texto
  normal se agrupa 8 ms. Así Ctrl+C no se adelanta ni se retrasa respecto al
  texto que lo precede.
- `acquireMuxLink()` comparte **un solo proxy por socket** entre todas las
  terminales y Canvas, con suscriptores propios y cierre al último suscriptor.
- Si aun así se usa el fallback, queda registrado como `[input] fallback CLI`
  en el canal «WezTerm Pane» y como `[wezterm canvas] fallback CLI` en
  `exthost.log`: señal temprana de que el proxy está caído.
- El proxy usa una config Lua mínima generada en `%TEMP%` que apunta al socket
  privado `mywezz.sock`; no toca la GUI del usuario.

### Auditoría de teclado

`npm run test:input` crea un pane con un lector de bytes en crudo y comprueba 13
casos (Ctrl+C, Ctrl+D, Ctrl+X, Ctrl+Z, Esc, Enter, Tab, Backspace, flechas,
Shift+Tab, Ctrl+flecha y texto) por las dos vías: PDU del mux y CLI
`--no-paste`. Documenta además que `send-text` **con** paste convierte Enter en
`0D 0A`, otra razón para no usarlo con TUI.

`npm test` incluye además:
- `scripts/shared-link-test.mjs`: dos suscriptores comparten un único proxy,
  ambos reciben los eventos de render y el proceso se cierra al irse el último.
- `scripts/selection-test.mjs`: comprueba con las funciones reales del Canvas
  que un arrastre hasta el borde se acota a la rejilla, que el arrastre inverso
  copia lo mismo y que `inSelection(10, 0)` ya no desborda.

Esto se aplica tanto al perfil TERMINAL como al Canvas. El bridge `.exe` no se
ha recompilado: toda la lógica nueva vive en TypeScript.

> Nota: WezTerm `20240203-110809` no expone un subcomando CLI para fijar
> `cols`/`rows` absolutos. Por eso la extensión crea dos panes auxiliares de
> 1 celda junto al pane real y el bridge usa `adjust-pane-size` contra ellos;
> así el resize es exacto también en OpenCode/nvim.

### Socket del mux propio

La extensión levanta `wezterm-mux-server.exe --daemonize` con un archivo Lua
generado en `~/.local/share/wezterm/mywezz-server.lua`. Ese config carga el
`wezterm.lua` del usuario (para conservar shell, entorno y `term`) y añade un
`unix_domains` con `socket_path = ~/.local/share/wezterm/mywezz.sock` y una
rejilla de 600x240. Si el socket ya responde, se reutiliza; si no, se arranca el
servidor. Todo queda fuera de la GUI: ni se roba el foco ni se oculta ventana
alguna. Para diagnosticar, define `WEZTERM_PANE_DEBUG=1` antes de abrir el panel.

## Ajustes

- `weztermPane.weztermExe` — ruta a `wezterm.exe`
- `weztermPane.bridgeExe` — bridge alternativo (opcional)
- `weztermPane.pollMs` — intervalo de refresco ANSI (por defecto 30); el enlace persistente añade snapshots por evento sobre esa base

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

> No recompiles el bridge en Windows: Smart App Control bloquea los
> ejecutables recién compilados. La lógica nueva (input persistente y snapshots
> por evento) se hace desde Node con `wezterm.exe cli proxy`.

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
