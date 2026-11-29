// Prueba la lógica de resaltado/copia del Canvas sin VS Code: extrae las
// funciones reales de webview.ts y comprueba límites, arrastre inverso y texto.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const fail = (msg) => { console.error("SELECTION FAIL:", msg); process.exit(1); };
const src = fs.readFileSync(path.join(root, "src", "webview.ts"), "utf8");
const start = src.indexOf("function cellFromPoint(e) {");
const end = src.indexOf("\nconst searchbar =", start);
if (start < 0 || end < 0) fail("no se encontraron las funciones de selección");

const harness = new Function(`
  let selStart = null, selEnd = null;
  let cols = 10, rows = 3, charW = 10, charH = 20, viewOffset = 0;
  const canvas = { getBoundingClientRect: () => ({ left: 0, top: 0 }) };
  const cells = [], scrollback = [];
  function draw() {}
  ${src.slice(start, end).replace(/\\\\/g, "\\")}
  return {
    cellFromPoint, inSelection, selectedText, hasSelection,
    set(a, b) { selStart = a; selEnd = b; },
    setCells(rows) { cells.length = 0; for (const r of rows) cells.push(r); },
  };
`)();
const row = (s) => [...s].map((ch) => ({ ch }));
harness.setCells([row("abcdefghij"), row("0123456789"), row("xxxxxxxxxx")]);

const p = harness.cellFromPoint({ clientX: 500, clientY: 500 });
if (p.x !== 9 || p.y !== 2) fail(`celda fuera del cuadro: ${JSON.stringify(p)}`);

harness.set({ x: 8, y: 0 }, { x: 2, y: 1 });
const expected = [
  [8, 0, true], [9, 0, true], [7, 0, false],
  [0, 1, true], [2, 1, true], [3, 1, false],
  [0, 2, false], [10, 0, false], [-1, 0, false],
];
for (const [x, y, want] of expected) {
  if (harness.inSelection(x, y) !== want) fail(`inSelection(${x},${y}) = ${harness.inSelection(x, y)}, esperado ${want}`);
}
if (harness.selectedText() !== "ij\n012") fail(`texto: ${JSON.stringify(harness.selectedText())}`);

// Arrastre inverso: mismo resultado.
harness.set({ x: 2, y: 1 }, { x: 8, y: 0 });
if (harness.selectedText() !== "ij\n012") fail("el arrastre inverso no selecciona lo mismo");
if (!harness.hasSelection()) fail("hasSelection() debería ser true");

console.log(JSON.stringify({ ok: true, cell: p, text: "ij\\n012" }));
process.exit(0);
