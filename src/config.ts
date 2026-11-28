import * as fs from "fs";
import * as path from "path";

export interface WezTermTheme {
  ansi: string[];
  foreground: string;
  background: string;
  cursorBg: string;
  cursorFg: string;
  selectionBg: string;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  scrollbackLines: number;
}

export const DEFAULT_THEME: WezTermTheme = {
  ansi: [
    "#45475a", "#f38ba8", "#a6e3a1", "#f9e2af",
    "#89b4fa", "#f5c2e7", "#94e2d5", "#bac2de",
    "#585b70", "#f38ba8", "#a6e3a1", "#f9e2af",
    "#89b4fa", "#f5c2e7", "#94e2d5", "#a6adc8",
  ],
  foreground: "#cdd6f4",
  background: "#1e1e2e",
  cursorBg: "#f5e0dc",
  cursorFg: "#1e1e2e",
  selectionBg: "#585b70",
  fontFamily: "JetBrainsMono Nerd Font",
  fontSize: 11,
  lineHeight: 1.05,
  scrollbackLines: 20000,
};

function configFile(): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  return path.join(home, ".config", "wezterm", "wezterm.lua");
}

function hexValue(src: string, key: string): string | undefined {
  const match = src.match(new RegExp(`\\b${key}\\s*=\\s*["'](#[0-9a-fA-F]{3,8})["']`));
  return match?.[1];
}

function hexList(src: string, key: string): string[] {
  const block = src.match(new RegExp(`\\b${key}\\s*=\\s*\\{([\\s\\S]*?)\\}`));
  if (!block) return [];
  return [...block[1].matchAll(/["'](#[0-9a-fA-F]{3,8})["']/g)].map((m) => m[1]);
}

function numberValue(src: string, key: string): number | undefined {
  const match = src.match(new RegExp(`\\b${key}\\s*=\\s*([0-9]+(?:\\.[0-9]+)?)`));
  const value = match ? Number(match[1]) : NaN;
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Lee la configuración real de WezTerm; si falta o no se puede analizar,
 *  devuelve los valores por defecto (Catppuccin Mocha). */
export function readWezTermConfig(): WezTermTheme {
  let src: string;
  try {
    src = fs.readFileSync(configFile(), "utf8");
  } catch {
    return { ...DEFAULT_THEME, ansi: [...DEFAULT_THEME.ansi] };
  }

  const ansi = hexList(src, "ansi");
  const brights = hexList(src, "brights");
  const font = src
    .match(/font_with_fallback\s*\(\s*\{([\s\S]*?)\}/)?.[1]
    ?.match(/["']([^"']+)["']/)?.[1];

  return {
    ansi: ansi.length === 8 && brights.length === 8
      ? [...ansi, ...brights]
      : [...DEFAULT_THEME.ansi],
    foreground: hexValue(src, "foreground") ?? DEFAULT_THEME.foreground,
    background: hexValue(src, "background") ?? DEFAULT_THEME.background,
    cursorBg: hexValue(src, "cursor_bg") ?? DEFAULT_THEME.cursorBg,
    cursorFg: hexValue(src, "cursor_fg") ?? DEFAULT_THEME.cursorFg,
    selectionBg: hexValue(src, "selection_bg") ?? DEFAULT_THEME.selectionBg,
    fontFamily: font ?? DEFAULT_THEME.fontFamily,
    fontSize: numberValue(src, "font_size") ?? DEFAULT_THEME.fontSize,
    lineHeight: numberValue(src, "line_height") ?? DEFAULT_THEME.lineHeight,
    scrollbackLines: numberValue(src, "scrollback_lines") ?? DEFAULT_THEME.scrollbackLines,
  };
}
