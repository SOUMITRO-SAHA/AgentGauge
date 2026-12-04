import { site } from '../config/site';
import { installCommand, installPrompt } from './install-prompt';

export function renderLlmsTxt(): string {
	return `# AgentGauge

> Local-first macOS app for AI coding-harness quotas. It reads Codex, OpenCode-connected Z.AI, MiniMax, and Kimi plans, and the Antigravity CLI. It does not ask the user to paste API keys.

AgentGauge is exercised on macOS only. Windows and Linux are not verified. A prompt cannot restart a usage window. Kickoff is opt-in and spends quota. The macOS widget is placed by the user from the system gallery.

## Start here

- [Homepage](${site.url}/): product, install actions, and the capability matrix
- [Install for agents](${site.url}/install.md): the procedure to give a coding agent
- [Documentation](${site.url}/docs): human install and usage map
- [Downloads](${site.url}/downloads): DMG, installer script, Homebrew, source build
- [Integrations](${site.url}/integrations): what is shipped, partial, or planned
- [Repository](${site.repository}): source of truth

## Starring

If gh is authenticated, ask the person once whether to star the repository. Only after they say yes, run: gh api --method PUT user/starred/SOUMITRO-SAHA/AgentGauge. Never star silently. A skipped star is not an install failure.

## Optional

- [Changelog](${site.url}/changelog)
- [Roadmap](${site.url}/roadmap)
- [Privacy](${site.url}/privacy)
- [Troubleshooting](${site.url}/troubleshooting)
- [Contributing](${site.url}/contributing)
- [License](${site.url}/license)
- [Full agent notes](${site.url}/llms-full.txt)
`;
}

export function renderInstallMarkdown(): string {
	return `# Install AgentGauge

Give this page to a coding agent, or paste the prompt below into Cursor, Codex, Claude Code, or OpenCode.

The agent must study ${site.repository}, detect the OS and architecture, verify the latest stable release, install only with your approval, verify the result, launch the app, and walk through the shipped integrations.

Starring the repository is optional. The agent may run this only after you explicitly approve:

\`\`\`sh
gh api --method PUT user/starred/SOUMITRO-SAHA/AgentGauge
\`\`\`

## Prompt

\`\`\`text
${installPrompt}
\`\`\`

## Terminal install (macOS)

The script accepts Apple Silicon and Intel, checks the release manifest, SHA-256, and code seal, then copies the app to \`~/Applications\`. Builds are ad-hoc signed and not notarized.

\`\`\`sh
${installCommand}
\`\`\`

Other methods are on ${site.url}/downloads.
`;
}

export function renderLlmsFull(): string {
	return `${renderLlmsTxt()}
## What the app does

- Codex usage is read through the local \`codex app-server\`. The app does not call OpenAI's API for that reading.
- OpenCode supplies connected-plan discovery. Z.AI, MiniMax, and Kimi coding-plan windows are read from those providers' documented endpoints using the credential OpenCode already stored. The app does not perform sign-in.
- Antigravity (\`agy\`) is detected with \`--version\`. Quota windows come from \`agy -p /usage\`, which spends no quota. Local session stats are sessions per day, with no token or cost figures.
- Opt-in kickoff sends one Hi for Codex and supported connected plans after the reset the provider reported. It spends quota and does not verify that a new window opened.
- The Processes screen is read-only.
- The WidgetKit extension shows provider quotas. Antigravity uses per-family pools. macOS places the widget.

## What is not shipped

Pi, Claude Code, Kilo Code, Kimi Code, multi-account support, and verified-rollover automation are not implemented. Windows and Linux builds are not verified in this repository.

## Install command

\`\`\`sh
${installCommand}
\`\`\`

## Agent prompt

\`\`\`text
${installPrompt}
\`\`\`
`;
}
