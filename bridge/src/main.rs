use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;
use std::time::Duration;

#[derive(Deserialize, Debug)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Inbound {
    Spawn {
        cwd: Option<String>,
        cols: u16,
        rows: u16,
        shell: Option<String>,
        #[serde(default)]
        args: Vec<String>,
    },
    Attach { pane: u32, cols: u16, rows: u16 },
    Input { pane: u32, data: String },
    Resize { pane: u32, cols: u16, rows: u16 },
    Scrollback { pane: u32, from: i32, to: i32 },
    Kill { pane: u32 },
}

#[derive(Serialize, Debug)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Outbound {
    Ready { pane: u32 },
    Write { pane: u32, data: String },
    Scrollback { pane: u32, data: String },
    Closed { pane: u32, code: i32 },
    Error { message: String },
}

fn emit(msg: &Outbound) {
    if let Ok(line) = serde_json::to_string(msg) {
        let mut out = io::stdout().lock();
        let _ = writeln!(out, "{}", line);
        let _ = out.flush();
    }
}

fn wezterm_exe() -> PathBuf {
    if let Ok(p) = std::env::var("WEZTERM_PANE_EXE") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    PathBuf::from(r"C:\Program Files\WezTerm\wezterm.exe")
}

fn socket_env() {
    if std::env::var_os("WEZTERM_UNIX_SOCKET").is_none() {
        if let Some(home) = std::env::var_os("USERPROFILE") {
            let mut sock = PathBuf::from(home);
            sock.push(".local");
            sock.push("share");
            sock.push("wezterm");
            sock.push("sock");
            if sock.exists() {
                std::env::set_var("WEZTERM_UNIX_SOCKET", sock);
            }
        }
    }
}

fn run_cli_raw(raw_args: &[&str]) -> Result<String> {
    let exe = wezterm_exe();
    let mut child = Command::new(&exe)
        .args(raw_args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("failed to run {}", exe.display()))?;
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let _ = child.stdout.take().unwrap().read_to_end(&mut stdout);
    let _ = child.stderr.take().unwrap().read_to_end(&mut stderr);
    let status = child.wait()?;
    if !status.success() {
        return Err(anyhow!(
            "wezterm {} failed: {}",
            raw_args.join(" "),
            String::from_utf8_lossy(&stderr)
        ));
    }
    Ok(String::from_utf8_lossy(&stdout).into_owned())
}

fn run_cli(raw_args: &[&str]) -> Result<String> {
    Ok(run_cli_raw(raw_args)?.trim().to_string())
}

fn cli(args: &[&str]) -> Result<String> {
    let mut full = vec!["cli", "--prefer-mux", "--no-auto-start"];
    full.extend_from_slice(args);
    run_cli(&full)
}

/// `get-text --escapes` es un repintado completo. Conserva los espacios
/// iniciales de la primera línea y descarta solo el CRLF final: si se alimenta
/// al emulador con ese salto extra, toda la pantalla se desplaza una fila y se
/// contamina el scrollback.
fn get_text(pane: u32, range: &[&str]) -> Result<String> {
    let pane_id = pane.to_string();
    let mut full = vec![
        "cli", "--prefer-mux", "--no-auto-start", "get-text",
        "--pane-id", &pane_id,
    ];
    full.extend_from_slice(range);
    full.push("--escapes");
    let text = run_cli_raw(&full)?;
    // WezTerm añade un salto de más tras la última fila; con el emulador en la
    // última línea ese salto provoca un scroll y desplaza toda la captura.
    Ok(text.trim_end_matches(['\r', '\n']).to_string())
}

fn parse_pane(text: &str) -> Result<u32> {
    text.lines()
        .next()
        .and_then(|s| s.trim().parse().ok())
        .context("could not parse pane id")
}

fn pane_size(pane: u32) -> Result<(u16, u16)> {
    let pane_id = pane.to_string();
    let list = cli(&["list"])?;
    list.lines()
        .find_map(|line| {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.get(2).copied() != Some(pane_id.as_str()) {
                return None;
            }
            let size = parts.get(4)?.split('x').collect::<Vec<_>>();
            if size.len() != 2 {
                return None;
            }
            Some((size[0].parse::<u16>().ok()?, size[1].parse::<u16>().ok()?))
        })
        .context("could not read current pane size")
}

/// Esta versión de WezTerm no tiene un subcomando CLI para fijar cols/rows
/// directamente: `adjust-pane-size` es direccional y su efecto depende de qué
/// lado del split esté el pane. Probamos, medimos y corregimos el signo.
fn nudge_axis(pane: u32, target: u16, horizontal: bool) -> Result<()> {
    let pane_id = pane.to_string();
    let axis = |size: (u16, u16)| if horizontal { size.0 as i32 } else { size.1 as i32 };
    let mut before = axis(pane_size(pane)?);
    let mut remaining = target as i32 - before;
    let mut invert = false;

    for _ in 0..4 {
        if remaining == 0 {
            break;
        }
        let grow = (remaining > 0) ^ invert;
        let direction = match (horizontal, grow) {
            (true, true) => "Right",
            (true, false) => "Left",
            (false, true) => "Down",
            (false, false) => "Up",
        };
        let amount = remaining.abs().to_string();
        cli(&["adjust-pane-size", "--pane-id", &pane_id, direction, "--amount", &amount])?;
        let after = axis(pane_size(pane)?);
        let moved = after - before;
        if moved == 0 {
            break; // pane sin hermanos: este WezTerm no puede redimensionarlo
        }
        if moved.signum() != remaining.signum() {
            invert = !invert;
        }
        before = after;
        remaining -= moved;
    }
    Ok(())
}

fn resize_pane(pane: u32, cols: u16, rows: u16) -> Result<()> {
    pane_size(pane)?;
    nudge_axis(pane, cols, true)?;
    nudge_axis(pane, rows, false)?;
    Ok(())
}

enum Event {
    Msg(Inbound),
}

fn main() {
    socket_env();
    let (tx, rx): (Sender<Event>, Receiver<Event>) = mpsc::channel();

    // Reader thread for stdin commands.
    let cmd_tx = tx.clone();
    thread::spawn(move || {
        let stdin = io::stdin();
        let mut reader = BufReader::new(stdin.lock());
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if let Ok(msg) = serde_json::from_str::<Inbound>(line.trim()) {
                        let _ = cmd_tx.send(Event::Msg(msg));
                    }
                }
            }
        }
    });

    let mut active_pane: Option<u32> = None;
    let mut last_render = String::new();
    let poll_interval = Duration::from_millis(
        std::env::var("WEZTERM_PANE_POLL_MS")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(30),
    );

    loop {
        let evt = match rx.recv_timeout(poll_interval) {
            Ok(e) => e,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Some(p) = active_pane {
                    match get_text(p, &[]) {
                        Ok(text) if text != last_render && !text.is_empty() => {
                            last_render = text.clone();
                            emit(&Outbound::Write { pane: p, data: text });
                        }
                        Ok(_) => {}
                        Err(e) => emit(&Outbound::Error { message: e.to_string() }),
                    }
                }
                continue;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };

        match evt {
            Event::Msg(msg) => match msg {
                Inbound::Spawn { cwd, cols, rows, shell, args } => {
                    let mut cmd: Vec<String> = vec!["spawn".into()];
                    if let Some(c) = cwd {
                        cmd.push("--cwd".into());
                        cmd.push(c);
                    }
                    if let Some(s) = shell {
                        cmd.push("--".into());
                        cmd.push(s);
                        cmd.extend(args);
                    }
                    let refs: Vec<&str> = cmd.iter().map(|s| s.as_str()).collect();
                    match cli(&refs).and_then(|s| parse_pane(&s)) {
                        Ok(p) => {
                            active_pane = Some(p);
                            emit(&Outbound::Ready { pane: p });
                            if let Err(e) = resize_pane(p, cols, rows) {
                                emit(&Outbound::Error { message: e.to_string() });
                            }
                        }
                        Err(e) => emit(&Outbound::Error { message: e.to_string() }),
                    }
                }
                Inbound::Attach { pane: p, cols, rows } => {
                    active_pane = Some(p);
                    emit(&Outbound::Ready { pane: p });
                    if let Err(e) = resize_pane(p, cols, rows) {
                        emit(&Outbound::Error { message: e.to_string() });
                    }
                }
                Inbound::Input { pane: p, data } => {
                    let _ = Command::new(wezterm_exe())
                        .args(["cli", "--prefer-mux", "--no-auto-start", "send-text",
                               "--pane-id", &p.to_string(), "--", &data])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status();
                }
                Inbound::Resize { pane: p, cols, rows } => {
                    if let Err(e) = resize_pane(p, cols, rows) {
                        emit(&Outbound::Error { message: e.to_string() });
                    }
                }
                Inbound::Scrollback { pane: p, from, to } => {
                    let from = from.to_string();
                    let to = to.to_string();
                    match get_text(p, &["--start-line", &from, "--end-line", &to]) {
                        Ok(data) => emit(&Outbound::Scrollback { pane: p, data }),
                        Err(e) => emit(&Outbound::Error { message: e.to_string() }),
                    }
                }
                Inbound::Kill { pane: p } => {
                    let _ = cli(&["kill-pane", "--pane-id", &p.to_string()]);
                    emit(&Outbound::Closed { pane: p, code: 0 });
                    break;
                }
            },
        }
    }
}
