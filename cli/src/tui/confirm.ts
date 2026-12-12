/**
 * The confirmation overlay: the terminal's stand-in for a dialog, built from
 * the same Box/Text/Select primitives as everything else.
 *
 * Anything that changes persisted state asks here first. The rule mirrors
 * the desktop: the question names the consequence in plain words, the
 * default answer is "no", and neither colour nor icon carries the meaning —
 * the words do.
 */

import { Box, Select, SelectEvents, Text, type CliRenderer } from "@bettertui/core";

import { theme } from "./theme";

/** A yes/no question the user must answer before an action runs. */
export interface ConfirmQuestion {
  readonly title: string;
  readonly detail: string;
}

/** The live overlay. Owns its widgets until answered or dismissed. */
export class ConfirmOverlay {
  private readonly overlay: Box;
  private readonly list: Select;
  private settled = false;

  private constructor(
    renderer: CliRenderer,
    question: ConfirmQuestion,
    private readonly onAnswer: (confirmed: boolean) => void,
    private readonly onClose: (overlay: ConfirmOverlay) => void,
  ) {
    const tokens = theme();
    const width = Math.max(44, Math.min(64, renderer.terminalWidth - 8));
    const height = 10;
    this.overlay = new Box(renderer, {
      border: true,
      borderStyle: "round",
      borderColor: tokens.borderFocused,
      backgroundColor: tokens.surface,
      title: ` ${question.title} `,
      position: "absolute",
      width,
      height,
      flexDirection: "column",
    });
    this.overlay.add(
      new Text(renderer, {
        content: question.detail,
        fg: tokens.text,
        wrapMode: "word",
        height: 3,
        flexShrink: 0,
      }),
    );
    this.list = new Select(renderer, {
      options: [
        { name: "No — keep things as they are", description: "The safe default", value: "no" },
        { name: "Yes — do it", description: "Apply the change", value: "yes" },
      ],
      width: "100%",
      flexGrow: 1,
      showDescription: false,
    });
    this.overlay.add(this.list);
    this.overlay.add(
      new Text(renderer, {
        content: "↑↓ choose · enter confirm · esc no",
        fg: tokens.textMuted,
        height: 1,
        flexShrink: 0,
      }),
    );

    this.list.on(SelectEvents.ITEM_SELECTED, (_index: unknown, option: unknown) => {
      const chosen = option as { value?: unknown };
      this.settle(chosen?.value === "yes");
    });

    const top = Math.max(1, Math.floor((renderer.terminalHeight - height) / 2) - 2);
    const left = Math.max(1, Math.floor((renderer.terminalWidth - width) / 2));
    this.overlay.setPosition({ top, left });
    renderer.root.add(this.overlay);
    this.list.focus();
  }

  /** Opens the overlay; exactly one of onAnswer/onClose fires later. */
  static open(
    renderer: CliRenderer,
    question: ConfirmQuestion,
    onAnswer: (confirmed: boolean) => void,
    onClose: (overlay: ConfirmOverlay) => void,
  ): ConfirmOverlay {
    return new ConfirmOverlay(renderer, question, onAnswer, onClose);
  }

  /** Routes a key the global handler intercepted while the overlay is up. */
  handleKey(name: string): boolean {
    if (this.settled) return false;
    if (name === "escape") {
      this.settle(false);
      return true;
    }
    return false;
  }

  get isSettled(): boolean {
    return this.settled;
  }

  private settle(confirmed: boolean): void {
    if (this.settled) return;
    this.settled = true;
    this.list.destroy();
    this.overlay.destroy();
    const answer = this.onAnswer;
    this.onClose(this);
    answer(confirmed);
  }
}
