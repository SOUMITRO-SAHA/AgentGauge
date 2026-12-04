import { site } from '../config/site';

const CURSOR_PROMPT_URL = 'https://cursor.com/link/prompt';
const CURSOR_URL_LIMIT = 10_000;

/**
 * Instructions handed to the visitor's own coding agent.
 * Starring stays behind an explicit approval and is never part of a successful install.
 */
export const installPrompt = `Set up AgentGauge on this machine from the official repository.

Repository: ${site.repository}
Docs: ${site.url}/docs
Agent notes: ${site.url}/llms.txt
Install reference: ${site.url}/install.md

Work in order. Stop and ask before any step that needs approval: installing software, replacing an existing app, approving the macOS Gatekeeper prompt, or starring the repository.

1. Study the official AgentGauge repository. Use the README and docs/getting-started.md as the source of truth. Describe only integrations the repository implements.
2. Detect the operating system and CPU architecture. Published builds are exercised on macOS (Apple Silicon and Intel). If this machine is not macOS, stop and say so.
3. Verify the latest stable GitHub release. Ignore drafts and prereleases. Confirm a universal DMG asset exists before offering it.
4. Choose the install method with the user: the universal DMG, \`curl -fsSL ${site.installerUrl} | sh\`, Homebrew (\`brew install --cask --appdir="$HOME/Applications" SOUMITRO-SAHA/agentgauge/agentgauge\`), or a local build (\`cd app && bun install && bun run build:install\`) when they do not want a downloaded binary.
5. Install only after the user agrees. Leave ~/Library/Application Support/AgentGauge/ in place. Do not pass --no-quarantine.
6. Verify the installation: the app is at the chosen Applications path, the code seal checks, and the version matches the release or the build just produced.
7. Launch AgentGauge. Release and local builds are ad-hoc signed and not notarized. If Gatekeeper blocks the first open, tell the user to Control-click the app and choose Open, or allow it in System Settings → Privacy & Security.
8. Guide the user through the supported integrations: Codex through the local codex app-server; OpenCode-connected Z.AI, MiniMax, and Kimi coding plans; Antigravity through its documented agy /usage command. Pi, Claude Code, Kilo Code, and Kimi Code are not shipped. Kickoff is opt-in for Codex and supported connected plans, and it spends quota. A prompt cannot restart a usage window. The widget is added from the macOS widget gallery; the app does not place it.
9. If the GitHub CLI is installed, ask once whether to star SOUMITRO-SAHA/AgentGauge. After an explicit yes, run: gh api --method PUT user/starred/SOUMITRO-SAHA/AgentGauge
Never run that command without the approval. Do not star silently. Skipping the star does not fail the install.

Report the commands you ran, what you verified, and anything you could not do.`;

export const installCommand = `curl -fsSL ${site.installerUrl} | sh`;

/**
 * Cursor's documented web prompt link. Returns null when the encoded URL
 * exceeds the published length limit, so the page can omit the action.
 */
export function cursorPromptLink(prompt: string): string | null {
	const url = new URL(CURSOR_PROMPT_URL);
	url.searchParams.set('text', prompt);
	const href = url.toString();
	return href.length <= CURSOR_URL_LIMIT ? href : null;
}

export const cursorInstallLink = cursorPromptLink(installPrompt);
