import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";

/** Socket por defecto donde WezTerm escucha cuando no hay variables de entorno. */
const DEFAULT_SOCKET = path.join(
  process.env.USERPROFILE ?? "",
  ".local",
  "share",
  "wezterm",
  "sock"
);

let cachedSocket: string | undefined;

function log(message: string): void {
  if (process.env.WEZTERM_PANE_DEBUG) {
    console.error(`[wezterm socket] ${message}`);
  }
}

/** Comprueba un socket lanzando `cli list`. No basta con que el archivo
 *  exista: tras un reinicio puede quedar un `sock` huérfano de una sesión
 *  anterior al que nadie escucha. */
function probe(
  wezterm: string,
  socket: string | undefined,
  autoStart: boolean,
  timeoutMs = 2000
): Promise<boolean> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (socket) env.WEZTERM_UNIX_SOCKET = socket;
    else delete env.WEZTERM_UNIX_SOCKET;
    const args = [
      "cli",
      "--prefer-mux",
      ...(autoStart ? [] : ["--no-auto-start"]),
      "list",
    ];
    let child;
    try {
      child = spawn(wezterm, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      resolve(false);
      return;
    }
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (child.exitCode === null && !child.killed) child.kill();
      resolve(ok);
    };
    // Drenar las tuberías evita que la CLI se bloquee escribiendo en ellas.
    child.stdout?.on("data", () => undefined);
    child.stderr?.on("data", () => undefined);
    child.on("error", () => finish(false));
    child.on("exit", (code) => finish(code === 0));
    timer = setTimeout(() => finish(false), timeoutMs);
  });
}

function candidateSockets(): string[] {
  const out: string[] = [];
  const add = (socket?: string) => {
    if (socket && !out.includes(socket)) out.push(socket);
  };
  // Primero el que ya funcionó, para no repetir sondeos en cada comando.
  add(cachedSocket);
  // VS Code heredó probablemente el socket del GUI que lo lanzó.
  add(process.env.WEZTERM_UNIX_SOCKET);
  add(DEFAULT_SOCKET);
  const dir = path.dirname(DEFAULT_SOCKET);
  try {
    // No usar statSync: en Windows los archivos de socket dan EACCES. El
    // sufijo es el PID del GUI, así que ordenar por él equivale a ordenar
    // por antigüedad.
    fs.readdirSync(dir)
      .filter((name) => /^gui-sock-\d+$/.test(name))
      .sort((a, b) => Number(b.split("-").pop()) - Number(a.split("-").pop()))
      .forEach((name) => add(path.join(dir, name)));
  } catch {
    /* directorio todavía no creado */
  }
  return out;
}

/** Elige el primer socket que responde. Si ninguno responde, pide a la CLI
 *  que levante el mux por defecto; es lo que ocurre tras un arranque limpio
 *  cuando WezTerm no se ha abierto todavía. */
export async function resolveWezTermSocket(wezterm: string): Promise<string> {
  const candidates = candidateSockets();
  log(`candidatos: ${candidates.map((s) => path.basename(s)).join(", ") || "(ninguno)"}`);
  for (const socket of candidates) {
    const ok = await probe(wezterm, socket, false);
    log(`${path.basename(socket)}: ${ok ? "responde" : "no responde"}`);
    if (ok) {
      cachedSocket = socket;
      return socket;
    }
  }
  if (await probe(wezterm, undefined, true, 6000)) {
    log("mux iniciado en el socket por defecto");
    cachedSocket = DEFAULT_SOCKET;
    return DEFAULT_SOCKET;
  }
  throw new Error(
    "No hay ningún mux de WezTerm accesible. Abre WezTerm una vez y vuelve a intentarlo."
  );
}
