use std::cell::RefCell;
use std::sync::Arc;
use wasm_bindgen::prelude::*;
use wezterm_term::color::{ColorAttribute, ColorPalette};
use wezterm_term::{Intensity, Terminal, TerminalConfiguration, TerminalSize, Underline};

#[derive(Debug)]
struct Cfg;

impl TerminalConfiguration for Cfg {
    fn color_palette(&self) -> ColorPalette {
        ColorPalette::default()
    }
}

thread_local! {
    static TERM: RefCell<Option<Terminal>> = const { RefCell::new(None) };
}

fn escape_json(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn color_json(color: ColorAttribute, out: &mut String) {
    match color {
        ColorAttribute::Default => out.push_str("\"d\""),
        ColorAttribute::PaletteIndex(i) => {
            out.push_str("\"p");
            out.push_str(&i.to_string());
            out.push('"');
        }
        ColorAttribute::TrueColorWithPaletteFallback(rgb, _)
        | ColorAttribute::TrueColorWithDefaultFallback(rgb) => {
            let (r, g, b, _) = rgb.as_rgba_u8();
            out.push_str("\"rgb(");
            out.push_str(&r.to_string());
            out.push(',');
            out.push_str(&g.to_string());
            out.push(',');
            out.push_str(&b.to_string());
            out.push_str(")\"");
        }
    }
}

#[wasm_bindgen]
pub fn init(cols: u32, rows: u32) {
    let size = TerminalSize {
        cols: cols as usize,
        rows: rows as usize,
        pixel_width: cols as usize * 8,
        pixel_height: rows as usize * 16,
        dpi: 0,
    };
    let term = Terminal::new(
        size,
        Arc::new(Cfg),
        "WezTerm",
        env!("CARGO_PKG_VERSION"),
        Box::new(Vec::new()),
    );
    TERM.with(|slot| *slot.borrow_mut() = Some(term));
}

#[wasm_bindgen]
pub fn resize(cols: u32, rows: u32) {
    TERM.with(|slot| {
        if let Some(term) = slot.borrow_mut().as_mut() {
            term.resize(TerminalSize {
                cols: cols as usize,
                rows: rows as usize,
                pixel_width: cols as usize * 8,
                pixel_height: rows as usize * 16,
                dpi: 0,
            });
        }
    });
}

#[wasm_bindgen]
pub fn feed(data: &[u8]) {
    TERM.with(|slot| {
        if let Some(term) = slot.borrow_mut().as_mut() {
            term.advance_bytes(data);
        }
    });
}

#[wasm_bindgen]
pub fn render() -> String {
    TERM.with(|slot| {
        let borrow = slot.borrow();
        let Some(term) = borrow.as_ref() else {
            return "{\"rows\":[],\"cursor\":null}".to_string();
        };

        let mut out = String::from("{\"rows\":[");
        let screen = term.screen();
        let total = screen.scrollback_rows();
        let top = total.saturating_sub(screen.physical_rows);

        let mut first_row = true;
        for line in screen.lines_in_phys_range(top..total) {
            if !first_row {
                out.push(',');
            }
            first_row = false;
            out.push_str("{\"cells\":[");

            let mut first_cell = true;
            for cell in line.visible_cells() {
                if !first_cell {
                    out.push(',');
                }
                first_cell = false;
                out.push_str("{\"x\":");
                out.push_str(&cell.cell_index().to_string());
                out.push_str(",\"w\":");
                out.push_str(&cell.width().to_string());
                out.push_str(",\"t\":");
                escape_json(&cell.str(), &mut out);

                let attrs = cell.attrs();
                out.push_str(",\"fg\":");
                color_json(attrs.foreground(), &mut out);
                out.push_str(",\"bg\":");
                color_json(attrs.background(), &mut out);
                out.push_str(",\"b\":");
                out.push_str(if attrs.intensity() == Intensity::Bold { "1" } else { "0" });
                out.push_str(",\"i\":");
                out.push_str(if attrs.italic() { "1" } else { "0" });
                out.push_str(",\"u\":");
                out.push_str(if attrs.underline() != Underline::None { "1" } else { "0" });
                out.push_str(",\"r\":");
                out.push_str(if attrs.reverse() { "1" } else { "0" });
                out.push('}');
            }
            out.push_str("]}");
        }

        let cursor = term.cursor_pos();
        out.push_str("],\"cursor\":{\"x\":");
        out.push_str(&cursor.x.to_string());
        out.push_str(",\"y\":");
        out.push_str(&cursor.y.to_string());
        out.push_str(",\"shape\":");
        escape_json(&format!("{:?}", cursor.shape), &mut out);
        out.push_str(",\"vis\":");
        out.push_str(if matches!(
            format!("{:?}", cursor.visibility).as_str(),
            "Visible"
        ) {
            "true"
        } else {
            "false"
        });
        out.push_str("}}");
        out
    })
}

#[wasm_bindgen]
pub fn scrollback_len() -> u32 {
    TERM.with(|slot| {
        slot.borrow()
            .as_ref()
            .map(|t| {
                t.screen()
                    .scrollback_rows()
                    .saturating_sub(t.screen().physical_rows) as u32
            })
            .unwrap_or(0)
    })
}
