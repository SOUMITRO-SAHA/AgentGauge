# Website architecture

Astro 7 builds a static site. `output: 'static'`. The Cloudflare Worker in `src/worker.ts` serves `dist/` and has no application routes of its own.

## What talks to what

- `src/data/content.ts` holds product copy and the capability matrix.
- `src/data/github.ts` reads the public GitHub API at build time. `src/data/github-cache.ts` is the fallback snapshot. A missing or malformed response uses the cache. Counts are shown as returned, including zero.
- `src/data/install-prompt.ts` is the agent prompt. `cursorPromptLink` builds `https://cursor.com/link/prompt?text=…` and returns null past Cursor’s documented 10,000-character URL limit.
- `src/data/machine-docs.ts` renders `/llms.txt`, `/llms-full.txt`, and `/install.md`.
- `src/config/downloads.ts` decides when macOS download actions appear: the `PUBLIC_AGENTGAUGE_DOWNLOADS_ENABLED` flag, or a release snapshot that lists `AgentGauge-universal.dmg`.

Pages do not import the desktop app. Shared navigation is `src/config/navigation.ts`.

## Pages

`/` is the landing page. Supporting pages are `/downloads`, `/docs`, `/integrations`, `/changelog`, `/roadmap`, `/contributing`, `/privacy`, `/license`, `/troubleshooting`, and `/install`.

## Honesty boundary

Copy follows the repository README, not the PRD’s target behavior, when the two disagree. macOS is the only exercised platform. Antigravity has quota and session stats and does not have kickoff. Connected Z.AI, MiniMax, and Kimi plans use the credential OpenCode already stored. A prompt does not restart a usage window.
