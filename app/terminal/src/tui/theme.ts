/**
 * The terminal theme: the desktop's token palette, translated to terminal
 * colours. Named tokens rather than raw hex at call sites, so the light and
 * dark variants are one swap and no screen ever hardcodes a colour.
 */

export interface ThemeTokens {
  readonly name: "dark" | "light";
  readonly background: string;
  readonly surface: string;
  readonly text: string;
  readonly textMuted: string;
  readonly primary: string;
  readonly primaryForeground: string;
  readonly success: string;
  readonly warning: string;
  readonly error: string;
  readonly border: string;
  readonly borderFocused: string;
}

const DARK: ThemeTokens = {
  name: "dark",
  background: "#14161f",
  surface: "#1c1f2b",
  text: "#e2e8f0",
  textMuted: "#8b93a7",
  primary: "#7aa2f7",
  primaryForeground: "#10131c",
  success: "#3fd68f",
  warning: "#e0af68",
  error: "#f7768e",
  border: "#2c3140",
  borderFocused: "#7aa2f7",
};

const LIGHT: ThemeTokens = {
  name: "light",
  background: "#f4f5fa",
  surface: "#ffffff",
  text: "#1b2030",
  textMuted: "#5c6478",
  primary: "#3b5bdb",
  primaryForeground: "#ffffff",
  success: "#0f8a4e",
  warning: "#b45309",
  error: "#c2313f",
  border: "#c9cede",
  borderFocused: "#3b5bdb",
};

let current: ThemeTokens = DARK;

/** The tokens every screen renders with. */
export function theme(): ThemeTokens {
  return current;
}

/** Swaps the active token set and reports which is live. */
export function setTheme(name: "dark" | "light"): ThemeTokens {
  current = name === "light" ? LIGHT : DARK;
  return current;
}

/** True when nothing important is signalled by colour alone. */
export function tone(kind: "ok" | "warn" | "error" | "muted"): string {
  const tokens = theme();
  switch (kind) {
    case "ok":
      return tokens.success;
    case "warn":
      return tokens.warning;
    case "error":
      return tokens.error;
    case "muted":
      return tokens.textMuted;
  }
}
