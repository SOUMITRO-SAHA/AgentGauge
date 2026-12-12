/**
 * The command palette: one searchable list of every action the terminal app
 * can take, opened with Ctrl+P.
 *
 * The registry is the single source of truth for what the app can do —
 * screens, refreshes, theme, help, quit — so the palette, the help overlay,
 * and future automation all read the same list instead of each growing its
 * own. Authorization-sensitive actions (anything that spends quota) stay on
 * their screens behind confirmations; the palette only navigates, reads, and
 * changes appearance.
 */

import { Box, Input, InputEvents, Select, SelectEvents, Text, type CliRenderer } from "@bettertui/core";

import { theme } from "./theme";

/** One actionable entry in the palette. */
export interface PaletteAction {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly run: () => void | Promise<void>;
}

/** Substring match over label + hint, case-insensitive. */
export function filterActions(
  actions: readonly PaletteAction[],
  query: string,
): readonly PaletteAction[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return actions;
  return actions.filter(
    (action) =>
      action.label.toLowerCase().includes(needle) ||
      action.hint.toLowerCase().includes(needle) ||
      action.id.includes(needle),
  );
}

/** The live palette overlay. Owns its widgets until closed. */
export class CommandPalette {
  private readonly overlay: Box;
  private readonly input: Input;
  private readonly list: Select;
  private closed = false;

  private constructor(
    renderer: CliRenderer,
    actions: readonly PaletteAction[],
    private readonly onClose: (palette: CommandPalette) => void,
  ) {
    const tokens = theme();
    const width = Math.max(40, Math.min(64, renderer.terminalWidth - 8));
    const height = Math.max(10, Math.min(16, renderer.terminalHeight - 6));
    this.overlay = new Box(renderer, {
      border: true,
      borderStyle: "round",
      borderColor: tokens.borderFocused,
      backgroundColor: tokens.surface,
      title: " Commands ",
      position: "absolute",
      width,
      height,
      flexDirection: "column",
    });
    const prompt = new Box(renderer, { height: 1, flexShrink: 0 });
    this.input = new Input(renderer, {
      placeholder: "Type a command…",
      width: "100%",
      height: 1,
    });
    prompt.add(this.input);
    this.overlay.add(prompt);

    const hint = new Text(renderer, {
      content: "↑↓ choose · enter run · esc close",
      fg: tokens.textMuted,
      height: 1,
      flexShrink: 0,
    });
    this.list = new Select(renderer, {
      options: actions.map((action) => ({
        name: action.label,
        description: action.hint,
        value: action.id,
      })),
      width: "100%",
      flexGrow: 1,
      showDescription: false,
      showScrollIndicator: true,
    });
    this.overlay.add(this.list);
    this.overlay.add(hint);

    this.input.on(InputEvents.INPUT, (value: string) => {
      const visible = filterActions(actions, String(value));
      this.list.options = visible.map((action) => ({
        name: action.label,
        description: action.hint,
        value: action.id,
      }));
    });
    this.list.on(SelectEvents.ITEM_SELECTED, (_index: unknown, option: unknown) => {
      const chosen = option as { value?: unknown };
      const action = actions.find((candidate) => candidate.id === chosen?.value);
      this.close();
      if (action) void action.run();
    });

    const top = Math.max(1, Math.floor((renderer.terminalHeight - height) / 2) - 2);
    const left = Math.max(1, Math.floor((renderer.terminalWidth - width) / 2));
    this.overlay.setPosition({ top, left });
    renderer.root.add(this.overlay);
    this.input.focus();
  }

  /** Opens the palette over the current screen. */
  static open(
    renderer: CliRenderer,
    actions: readonly PaletteAction[],
    onClose: (palette: CommandPalette) => void,
  ): CommandPalette {
    return new CommandPalette(renderer, actions, onClose);
  }

  /** Routes a key the global handler intercepted while the palette is open. */
  handleKey(name: string): boolean {
    if (this.closed) return false;
    if (name === "escape") {
      this.close();
      return true;
    }
    return false;
  }

  /** Whether the palette's input currently owns the keyboard. */
  get isClosed(): boolean {
    return this.closed;
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.list.destroy();
    this.input.destroy();
    this.overlay.destroy();
    this.onClose(this);
  }
}
