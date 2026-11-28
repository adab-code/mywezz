//! Stub de E/S de terminal para `wasm32`.
//!
//! El núcleo de WezTerm solo necesita el emulador de terminal; dentro del
//! webview no existe un tty nativo. Estas implementaciones hacen que el crate
//! compile para WASM sin abrir `/dev/tty`, `CONIN$` ni pipes del sistema.

use crate::caps::Capabilities;
use crate::input::InputEvent;
use crate::surface::Change;
use crate::Result;
use std::time::Duration;

use super::{ScreenSize, Terminal};

/// Waker inerte: no hay bucle de eventos nativo dentro del webview.
#[derive(Clone, Default)]
pub struct WasmTerminalWaker;

impl WasmTerminalWaker {
    pub fn wake(&self) -> Result<()> {
        Ok(())
    }
}

/// Terminal ficticio: instanciar un tty real desde WASM no tiene sentido.
pub struct WasmTerminal;

impl WasmTerminal {
    pub fn new(_caps: Capabilities) -> Result<Self> {
        crate::bail!("terminal I/O is not available in WebAssembly")
    }
}

impl Terminal for WasmTerminal {
    fn set_raw_mode(&mut self) -> Result<()> {
        Ok(())
    }
    fn set_cooked_mode(&mut self) -> Result<()> {
        Ok(())
    }
    fn enter_alternate_screen(&mut self) -> Result<()> {
        Ok(())
    }
    fn exit_alternate_screen(&mut self) -> Result<()> {
        Ok(())
    }
    fn get_screen_size(&self) -> Result<ScreenSize> {
        Ok(ScreenSize {
            rows: 24,
            cols: 80,
            xpixel: 0,
            ypixel: 0,
        })
    }
    fn set_screen_size(&mut self, _size: ScreenSize) -> Result<()> {
        Ok(())
    }
    fn render(&mut self, _changes: &[Change]) -> Result<()> {
        Ok(())
    }
    fn flush(&mut self) -> Result<()> {
        Ok(())
    }
    fn poll_input(&mut self, _wait: Option<Duration>) -> Result<Option<InputEvent>> {
        Ok(None)
    }
    fn waker(&self) -> WasmTerminalWaker {
        WasmTerminalWaker
    }
}
