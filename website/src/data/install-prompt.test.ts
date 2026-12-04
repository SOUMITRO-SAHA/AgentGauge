import { expect, it } from 'bun:test';

import { cursorInstallLink, cursorPromptLink, installPrompt } from './install-prompt';
import { renderInstallMarkdown, renderLlmsFull, renderLlmsTxt } from './machine-docs';

it('tells the agent to verify the release and keep starring optional', () => {
	expect(installPrompt).toContain('https://github.com/SOUMITRO-SAHA/AgentGauge');
	expect(installPrompt).toContain('Detect the operating system');
	expect(installPrompt).toContain('latest stable GitHub release');
	expect(installPrompt).toContain('gh api --method PUT user/starred/SOUMITRO-SAHA/AgentGauge');
	expect(installPrompt).toContain('Never run that command without the approval');
	expect(installPrompt.toLowerCase()).not.toContain('you must star');
});

it('uses the documented Cursor prompt link when the prompt fits', () => {
	expect(cursorInstallLink?.startsWith('https://cursor.com/link/prompt?text=')).toBe(true);
	expect(cursorPromptLink('x'.repeat(20_000))).toBeNull();
});

it('publishes the same prompt in the machine-readable docs', () => {
	expect(renderLlmsTxt()).toContain('/install.md');
	expect(renderInstallMarkdown()).toContain(installPrompt);
	expect(renderLlmsFull()).toContain('Antigravity');
	expect(renderLlmsFull()).toContain('Windows and Linux builds are not verified');
});
