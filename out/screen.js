"use strict";
/**
 * Renderer diferencial para el stream de `wezterm cli get-text --escapes`.
 *
 * El bridge entrega una instantánea completa de la pantalla del pane en cada
 * cambio. Volcar esa instantánea con `\x1b[2J\x1b[H` destruye el estado de las
 * aplicaciones de pantalla completa (OpenCode, nvim, htop): borra el buffer
 * alternativo, introduce saltos de línea y hace que los cuadros se rompan.
 *
 * Esta clase convierte cada instantánea en una rejilla de celdas y emite solo
 * las celdas que cambiaron, posicionadas de forma absoluta. No se borra la
 * pantalla, no se escriben CR/LF y el cursor se guarda y se restaura.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.ScreenDiff = void 0;
/** Resaltado propio de selección (el mismo gris-azul del Canvas), para que el
 *  sombreado sea real aunque xterm.js esté en modo ratón del TUI. */
const SEL_SGR = "\x1b[0m\x1b[38;2;255;255;255m\x1b[48;2;88;91;112m";
function ordered(sel) {
    const a = sel.start.row < sel.end.row ||
        (sel.start.row === sel.end.row && sel.start.col <= sel.end.col)
        ? sel.start : sel.end;
    const b = a === sel.start ? sel.end : sel.start;
    return { a, b };
}
/** Bordes de la caja de OpenCode: no son parte del texto seleccionable. */
const BOX_CHARS = "┃│║┆┌┐└┘╭╮╰╯═─━";
/** Borde de caja codificado en UTF-8 pero leído como ANSI sobre la consola de
 *  Windows (lo que hace WezTerm al volcar `get-text`): U+2503 => "┃". */
const MOJIBAKE_BOX = "┃│║┆┌┐└┘╭╮╰╯═─━";
function isBoxChar(ch) {
    return !!ch && (BOX_CHARS.includes(ch) || MOJIBAKE_BOX.includes(ch));
}
function isWordChar(ch) {
    return !!ch && ch.trim() !== "" && !"()[]{}<>,;:\"'".includes(ch) && !isBoxChar(ch);
}
const EMPTY = { ch: " ", sgr: "\x1b[0m" };
function defaultAttrs() {
    return { bold: false, dim: false, italic: false, underline: false, reverse: false, strike: false };
}
/** Normaliza los atributos a una secuencia SGR canónica, comparable por texto. */
function sgrOf(a) {
    const p = [0];
    if (a.bold)
        p.push(1);
    if (a.dim)
        p.push(2);
    if (a.italic)
        p.push(3);
    if (a.underline)
        p.push(4);
    if (a.strike)
        p.push(9);
    if (a.reverse)
        p.push(7);
    if (a.fg) {
        if (a.fg.startsWith("#")) {
            const h = a.fg.slice(1);
            p.push(38, 2, parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16));
        }
        else {
            p.push(38, 5, Number(a.fg));
        }
    }
    if (a.bg) {
        if (a.bg.startsWith("#")) {
            const h = a.bg.slice(1);
            p.push(48, 2, parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16));
        }
        else {
            p.push(48, 5, Number(a.bg));
        }
    }
    return "\x1b[" + p.join(";") + "m";
}
function applySgr(a, params) {
    let i = 0;
    while (i < params.length) {
        const n = params[i++] ?? 0;
        switch (n) {
            case 0:
                Object.assign(a, defaultAttrs());
                break;
            case 1:
                a.bold = true;
                break;
            case 2:
                a.dim = true;
                break;
            case 3:
                a.italic = true;
                break;
            case 4:
                a.underline = true;
                break;
            case 7:
                a.reverse = true;
                break;
            case 9:
                a.strike = true;
                break;
            case 21:
            case 22:
                a.bold = false;
                a.dim = false;
                break;
            case 23:
                a.italic = false;
                break;
            case 24:
                a.underline = false;
                break;
            case 27:
                a.reverse = false;
                break;
            case 29:
                a.strike = false;
                break;
            case 39:
                a.fg = undefined;
                break;
            case 49:
                a.bg = undefined;
                break;
            case 38:
            case 48: {
                const mode = params[i++];
                let value;
                if (mode === 5)
                    value = String(params[i++] ?? 0);
                else if (mode === 2) {
                    const r = params[i++] ?? 0, g = params[i++] ?? 0, b = params[i++] ?? 0;
                    value = "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
                }
                if (n === 38)
                    a.fg = value;
                else
                    a.bg = value;
                break;
            }
            default:
                if (n >= 30 && n <= 37)
                    a.fg = String(n - 30);
                else if (n >= 40 && n <= 47)
                    a.bg = String(n - 40);
                else if (n >= 90 && n <= 97)
                    a.fg = String(n - 90 + 8);
                else if (n >= 100 && n <= 107)
                    a.bg = String(n - 100 + 8);
        }
    }
}
class ScreenDiff {
    cols = 0;
    rows = 0;
    previous = [];
    selection;
    resize(cols, rows) {
        if (cols === this.cols && rows === this.rows)
            return;
        this.cols = cols;
        this.rows = rows;
        this.previous = this.blank();
    }
    blank() {
        return Array.from({ length: this.rows }, () => Array.from({ length: this.cols }, () => ({ ...EMPTY })));
    }
    /** Selección que se pinta sobre la pantalla. null la quita. Se acota al
     *  contenido de la caja para no sombrear el borde ni el fondo de la terminal. */
    setSelection(sel) {
        if (!sel) {
            this.selection = undefined;
            return;
        }
        const { a, b } = ordered(sel);
        const ba = this.rowBounds(a.row);
        const bb = this.rowBounds(b.row);
        this.selection = ba && bb
            ? {
                start: { row: a.row, col: Math.max(a.col, ba.start) },
                end: { row: b.row, col: Math.min(b.col, bb.end) },
            }
            : sel;
    }
    /** Rango de columnas con texto real en una fila (tras el borde de la caja). */
    rowBounds(row) {
        if (row < 0 || row >= this.rows)
            return undefined;
        const cells = this.previous[row] ?? [];
        let start = cells.findIndex((cell) => isBoxChar(cell.ch));
        start = start >= 0 ? start + 1 : 0;
        while (start < this.cols - 1 && !cells[start]?.ch?.trim())
            start++;
        let end = this.cols - 1;
        while (end >= start && !cells[end]?.ch?.trim())
            end--;
        // Aunque la caja esté vacía devolvemos su primera columna de texto: el
        // cursor debe seguir parpadeando dentro del cuadro.
        return { start, end: Math.max(start, end) };
    }
    /** Posición del caret, deducida de la instantánea (WezTerm `get-text` no
     *  incluye la posición real del cursor). En OpenCode se coloca en el cuadro
     *  de texto; en un shell normal, justo detrás del último carácter escrito. */
    editorCursor() {
        // 1) OpenCode: fila con borde de caja.
        for (let r = 0; r < this.rows; r++) {
            const cells = this.previous[r] ?? [];
            if (!cells.some((cell) => isBoxChar(cell.ch)))
                continue;
            const bounds = this.rowBounds(r);
            if (!bounds)
                continue;
            // Si el TUI dibujó el cursor invertido en este instante, esa es su
            // posición exacta; si no, caemos al final del texto escrito.
            const reverse = cells.findIndex((cell) => cell.sgr.includes(";7m") || cell.sgr === "\x1b[7m");
            if (reverse >= 0)
                return { row: r, col: Math.min(this.cols - 1, reverse) };
            let last = -1;
            for (let c = bounds.start; c <= bounds.end; c++) {
                if (cells[c]?.ch?.trim())
                    last = c;
            }
            // Una fila del cuadro que solo tiene el borde no es el prompt: seguir
            // buscando evita mandar el caret al final de la pantalla (col 132).
            if (last < 0)
                continue;
            return { row: r, col: Math.min(this.cols - 1, last + 1) };
        }
        // 2) Shell normal: última fila con contenido, tras su último carácter.
        for (let r = this.rows - 1; r >= 0; r--) {
            const cells = this.previous[r] ?? [];
            for (let c = this.cols - 1; c >= 0; c--) {
                if (cells[c]?.ch?.trim()) {
                    return { row: r, col: Math.min(this.cols - 1, c + 1) };
                }
            }
        }
        return undefined;
    }
    /** Celda renderizada en (fila, columna), base 0. Se usa para restaurar el
     *  contenido original tras mostrar un aviso temporal. */
    cellAt(row, col) {
        return this.previous[row]?.[col] ?? { ...EMPTY };
    }
    /** Texto de la selección, leído de la última pantalla renderizada. */
    textInRange(sel) {
        const { a, b } = ordered(sel);
        const lines = [];
        for (let r = a.row; r <= b.row && r < this.rows; r++) {
            if (r < 0)
                continue;
            const from = r === a.row ? a.col : 0;
            const to = r === b.row ? b.col : this.cols - 1;
            let line = "";
            for (let c = Math.max(0, from); c <= Math.min(this.cols - 1, to); c++) {
                line += this.previous[r]?.[c]?.ch ?? " ";
            }
            lines.push(line.replace(/\s+$/, ""));
        }
        return lines.join("\n");
    }
    /** 2 clics = palabra bajo el cursor; 3 o más = toda la fila (el cuadro de
     *  texto de OpenCode). Se usa para que esos gestos produzcan una selección
     *  real y copiable, no el resaltado interno del TUI. */
    clickSelection(col, row, count) {
        if (row < 0 || row >= this.rows || col < 0 || col >= this.cols)
            return undefined;
        const cells = this.previous[row] ?? [];
        if (count >= 3) {
            const bounds = this.rowBounds(row);
            return bounds
                ? { start: { row, col: bounds.start }, end: { row, col: bounds.end } }
                : undefined;
        }
        const word = (c) => !!cells[c]?.ch && isWordChar(cells[c].ch);
        if (!word(col)) {
            let c = col;
            while (c + 1 < this.cols && !word(c + 1))
                c++;
            if (!word(c)) {
                c = col;
                while (c > 0 && !word(c - 1))
                    c--;
            }
            col = c;
        }
        if (!word(col))
            return undefined;
        let from = col;
        while (from > 0 && word(from - 1))
            from--;
        let to = col;
        while (to + 1 < this.cols && word(to + 1))
            to++;
        return { start: { row, col: from }, end: { row, col: to } };
    }
    /** Convierte la instantánea en celdas y devuelve el parche ANSI más la
     *  posición del cursor. El autor del parche debe colocar el cursor en esa
     *  posición para que xterm.js siga mostrando el parpadeo del cuadro de texto. */
    render(snapshot) {
        if (!this.cols || !this.rows)
            return { patch: "" };
        const grid = this.blank();
        const attrs = defaultAttrs();
        let sgr = sgrOf(attrs);
        let row = 0;
        let col = 0;
        const put = (ch) => {
            if (row < 0 || row >= this.rows || col < 0 || col >= this.cols)
                return;
            grid[row][col] = { ch, sgr };
            col++;
        };
        const fill = (r0, c0, r1, c1) => {
            for (let r = Math.max(0, r0); r <= Math.min(this.rows - 1, r1); r++) {
                for (let c = Math.max(0, c0); c <= Math.min(this.cols - 1, c1); c++) {
                    grid[r][c] = { ...EMPTY };
                }
            }
        };
        let i = 0;
        while (i < snapshot.length) {
            const code = snapshot.charCodeAt(i);
            if (code === 0x1b) {
                const next = snapshot.charAt(i + 1);
                if (next === "[") {
                    let j = i + 2;
                    while (j < snapshot.length && !/[A-Za-z@~]/.test(snapshot.charAt(j)))
                        j++;
                    const final = snapshot.charAt(j);
                    // WezTerm usa notación con ':' para colores extendidos
                    // (p. ej. `\x1b[38:2::255:255:255m`), mezclada con ';' en el resto.
                    const params = snapshot.slice(i + 2, j)
                        .split(";")
                        .flatMap((group) => group.split(":"))
                        .filter((s) => s !== "")
                        .map((s) => Number(s));
                    const n = (x, d = 1) => params.length && Number.isFinite(params[x]) ? params[x] : d;
                    switch (final) {
                        case "m":
                            applySgr(attrs, params);
                            sgr = sgrOf(attrs);
                            break;
                        case "H":
                        case "f":
                            row = n(0, 1) - 1;
                            col = n(1, 1) - 1;
                            break;
                        case "A":
                            row = Math.max(0, row - n(0));
                            break;
                        case "B":
                            row = Math.min(this.rows - 1, row + n(0));
                            break;
                        case "C":
                            col = Math.min(this.cols - 1, col + n(0));
                            break;
                        case "D":
                            col = Math.max(0, col - n(0));
                            break;
                        case "G":
                            col = n(0, 1) - 1;
                            break;
                        case "J": {
                            const p = n(0, 0);
                            if (p === 2 || p === 3)
                                fill(0, 0, this.rows - 1, this.cols - 1);
                            else if (p === 0)
                                fill(row, col, this.rows - 1, this.cols - 1);
                            else
                                fill(0, 0, row, col);
                            break;
                        }
                        case "K": {
                            const p = n(0, 0);
                            if (p === 2)
                                fill(row, 0, row, this.cols - 1);
                            else if (p === 0)
                                fill(row, col, row, this.cols - 1);
                            else
                                fill(row, 0, row, col);
                            break;
                        }
                    }
                    i = j + 1;
                    continue;
                }
                if (next === "]") {
                    // OSC: título, clipboard, hyperlinks… no afectan a la rejilla.
                    i += 2;
                    while (i < snapshot.length && snapshot.charCodeAt(i) !== 7) {
                        if (snapshot.charCodeAt(i) === 0x1b && snapshot.charAt(i + 1) === "\\") {
                            i += 2;
                            break;
                        }
                        i++;
                    }
                    i++;
                    continue;
                }
                // Secuencias de selección de juego de caracteres: ESC ( B, ESC ) 0…
                if ("()*+-./".includes(next)) {
                    i += 3;
                }
                else {
                    i += 2;
                }
                continue;
            }
            if (code === 13) {
                col = 0;
                i++;
                continue;
            }
            if (code === 10) {
                row = Math.min(this.rows - 1, row + 1);
                i++;
                continue;
            }
            if (code === 8) {
                col = Math.max(0, col - 1);
                i++;
                continue;
            }
            if (code === 9) {
                col = Math.min(this.cols - 1, (Math.floor(col / 8) + 1) * 8);
                i++;
                continue;
            }
            if (code < 0x20) {
                i++;
                continue;
            }
            // Un carácter puede ocupar más de una unidad UTF-16.
            const ch = snapshot.charAt(i);
            const pair = ch.charCodeAt(0);
            if (pair >= 0xd800 && pair <= 0xdbff && i + 1 < snapshot.length) {
                const low = snapshot.charCodeAt(i + 1);
                if (low >= 0xdc00 && low <= 0xdfff) {
                    put(ch + snapshot.charAt(i + 1));
                    i += 2;
                    continue;
                }
            }
            put(ch);
            i++;
        }
        // El resaltado se aplica a la rejilla antes del diff: al cambiar la
        // selección cambia el SGR de esas celdas y el repintado es incremental.
        if (this.selection) {
            const { a, b } = ordered(this.selection);
            for (let r = Math.max(0, a.row); r <= Math.min(this.rows - 1, b.row); r++) {
                const from = r === a.row ? a.col : 0;
                const to = r === b.row ? b.col : this.cols - 1;
                for (let c = Math.max(0, from); c <= Math.min(this.cols - 1, to); c++) {
                    grid[r][c].sgr = SEL_SGR;
                }
            }
        }
        const out = [];
        let wrote = false;
        for (let r = 0; r < this.rows; r++) {
            let c = 0;
            while (c < this.cols) {
                const cell = grid[r][c];
                const old = this.previous[r]?.[c];
                if (cell.ch === old?.ch && cell.sgr === old?.sgr) {
                    c++;
                    continue;
                }
                const runSgr = cell.sgr;
                let text = "";
                const start = c;
                while (c < this.cols) {
                    const cur = grid[r][c];
                    const prev = this.previous[r]?.[c];
                    if (cur.sgr !== runSgr || (cur.ch === prev?.ch && cur.sgr === prev?.sgr))
                        break;
                    text += cur.ch;
                    c++;
                }
                out.push(`\x1b[${r + 1};${start + 1}H${runSgr}${text}`);
                wrote = true;
            }
        }
        this.previous = grid;
        // Guardar/restaurar alrededor del diff es imprescindible: cada `\x1b[H`
        // mueve el caret de xterm.js. Sin esto, el cursor acaba en la última celda
        // repintada (o se pierde) y no parpadea donde el usuario está escribiendo.
        const patch = wrote ? "\x1b[s\x1b[0m" + out.join("") + "\x1b[u" : "";
        return { patch, cursor: this.editorCursor() };
    }
}
exports.ScreenDiff = ScreenDiff;
