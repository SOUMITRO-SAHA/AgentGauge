# Website design system

The marketing site copies the desktop app’s tokens so the two surfaces read as one product. Tokens live in `src/styles/global.css`. There is no Tailwind config file.

## Color

Brand ink `#111827`, teal `#25c6b7`, and amber `#f2b84b` are the only brand colors. Surfaces, text, borders, and status colors (`ok`, `warn`, `critical`) are the oklch tokens from the app. Use those tokens. Do not introduce a raw palette in a component.

## Type

- Display and headings: DM Sans, via `--font-display`.
- Body: Manrope, via `--font-sans`.
- Commands and asset names: the system monospace stack.

Long pages use the `.prose-site` rules on `Page.astro`.

## Space and radius

Spacing stays on a 4px grid (`p-4`, `gap-4`, `py-16`). Panels use `rounded-lg`. Controls use `rounded-md`. The header uses the `glass` utility, the same material as the app.

## Theme

`localStorage` key `theme` is `system`, `light`, or `dark`. The default is `system`, which follows `prefers-color-scheme`. The header button cycles the three modes. The inline script in `Base.astro` applies the choice before paint.

## Motion

Sections with `data-reveal` fade in when they enter the viewport. `prefers-reduced-motion: reduce` disables that and shortens transitions.

## Icons

Phosphor paths are generated into `src/data/icons.ts`. Add a name to `scripts/generate-icons.ts` and run `bun run icons:generate`. Do not add an icon webfont.
