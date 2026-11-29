import { createRequire } from "module";
import assert from "assert";

const require = createRequire(import.meta.url);
const { ScreenDiff } = require("../out/screen.js");

// Pantalla de 40x6 con una "caja de texto" en la fila 2, columnas 4..12.
const snapshot =
  "\x1b[1;1HholaTerminal" +
  "\x1b[3;1H\u2503\x1b[3;5HPEGADO-OK" +
  "\x1b[5;1Hfin";
const screen = new ScreenDiff();
screen.resize(40, 6);
screen.render(snapshot);

// La triple selección no debe incluir el borde (mojibake) ni el fondo.
const line = screen.clickSelection(5, 2, 3);
assert.deepStrictEqual(line, { start: { row: 2, col: 4 }, end: { row: 2, col: 12 } });
assert.strictEqual(screen.textInRange(line), "PEGADO-OK");

// Doble clic sobre la palabra: se acota a la palabra, no a toda la fila.
const word = screen.clickSelection(5, 2, 2);
assert.deepStrictEqual(word, { start: { row: 2, col: 4 }, end: { row: 2, col: 12 } });
assert.strictEqual(screen.textInRange(word), "PEGADO-OK");

// El resaltado viaja en el stream ANSI y cambia cuando cambia la selección.
screen.setSelection(word);
const patched = screen.render(snapshot).patch;
assert.ok(patched.includes("48;2;88;91;112"), "falta el resaltado de selección");
assert.ok(patched.includes("\x1b[3;5H"), "falta la posición absoluta de la celda");
const frame = screen.render(snapshot);
assert.deepStrictEqual(frame.cursor, { row: 2, col: 13 }, "el cursor no quedó en el cuadro");
assert.ok(patched.startsWith("\x1b[s"), "el diff no guarda el cursor");
assert.ok(patched.endsWith("\x1b[u"), "el diff no restaura el cursor");
assert.ok(!patched.includes("\x1b[?25l"), "el diff oculta el cursor del TUI");
assert.ok(!patched.includes("\x1b[?25h"), "el diff reinicia el parpadeo en cada snapshot");
assert.strictEqual(screen.cellAt(2, 4).ch, "P", "no se puede restaurar una celda del aviso");
screen.setSelection(undefined);
const cleared = screen.render(snapshot).patch;
assert.ok(!cleared.includes("48;2;88;91;112"), "el resaltado no se quitó");

// En un shell normal (sin caja) el caret va tras el último carácter escrito.
const shell = new ScreenDiff();
shell.resize(40, 6);
const shellFrame = shell.render("\x1b[1;1Hprompt\x1b[2;1H> hola");
assert.deepStrictEqual(shellFrame.cursor, { row: 1, col: 6 }, "caret del shell fuera de sitio");

console.log("terminal-selection: 5/5 OK");
