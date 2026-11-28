"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_THEME = void 0;
exports.readWezTermConfig = readWezTermConfig;
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
exports.DEFAULT_THEME = {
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
function configFile() {
    const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
    return path.join(home, ".config", "wezterm", "wezterm.lua");
}
function hexValue(src, key) {
    const match = src.match(new RegExp(`\\b${key}\\s*=\\s*["'](#[0-9a-fA-F]{3,8})["']`));
    return match?.[1];
}
function hexList(src, key) {
    const block = src.match(new RegExp(`\\b${key}\\s*=\\s*\\{([\\s\\S]*?)\\}`));
    if (!block)
        return [];
    return [...block[1].matchAll(/["'](#[0-9a-fA-F]{3,8})["']/g)].map((m) => m[1]);
}
function numberValue(src, key) {
    const match = src.match(new RegExp(`\\b${key}\\s*=\\s*([0-9]+(?:\\.[0-9]+)?)`));
    const value = match ? Number(match[1]) : NaN;
    return Number.isFinite(value) && value > 0 ? value : undefined;
}
/** Lee la configuración real de WezTerm; si falta o no se puede analizar,
 *  devuelve los valores por defecto (Catppuccin Mocha). */
function readWezTermConfig() {
    let src;
    try {
        src = fs.readFileSync(configFile(), "utf8");
    }
    catch {
        return { ...exports.DEFAULT_THEME, ansi: [...exports.DEFAULT_THEME.ansi] };
    }
    const ansi = hexList(src, "ansi");
    const brights = hexList(src, "brights");
    const font = src
        .match(/font_with_fallback\s*\(\s*\{([\s\S]*?)\}/)?.[1]
        ?.match(/["']([^"']+)["']/)?.[1];
    return {
        ansi: ansi.length === 8 && brights.length === 8
            ? [...ansi, ...brights]
            : [...exports.DEFAULT_THEME.ansi],
        foreground: hexValue(src, "foreground") ?? exports.DEFAULT_THEME.foreground,
        background: hexValue(src, "background") ?? exports.DEFAULT_THEME.background,
        cursorBg: hexValue(src, "cursor_bg") ?? exports.DEFAULT_THEME.cursorBg,
        cursorFg: hexValue(src, "cursor_fg") ?? exports.DEFAULT_THEME.cursorFg,
        selectionBg: hexValue(src, "selection_bg") ?? exports.DEFAULT_THEME.selectionBg,
        fontFamily: font ?? exports.DEFAULT_THEME.fontFamily,
        fontSize: numberValue(src, "font_size") ?? exports.DEFAULT_THEME.fontSize,
        lineHeight: numberValue(src, "line_height") ?? exports.DEFAULT_THEME.lineHeight,
        scrollbackLines: numberValue(src, "scrollback_lines") ?? exports.DEFAULT_THEME.scrollbackLines,
    };
}
