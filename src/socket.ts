import { ensureMuxServer } from "./mux";

/**
 * Antes esta función buscaba el `gui-sock-<pid>` de la ventana de WezTerm del
 * usuario. Eso hacía que cerrar o redimensionar esa ventana rompiera el panel
 * de VS Code. Ahora devuelve siempre el socket del mux headless propiedad de la
 * extensión (`mywezz.sock`), creándolo si no está vivo.
 */
export async function resolveWezTermSocket(wezterm: string): Promise<string> {
  const socket = await ensureMuxServer(wezterm);
  if (process.env.WEZTERM_PANE_DEBUG) {
    console.error(`[wezterm socket] mux propio: ${socket}`);
  }
  return socket;
}
