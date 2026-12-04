import type { APIRoute } from 'astro';

import { renderInstallMarkdown } from '../data/machine-docs';

export const GET: APIRoute = () =>
	new Response(renderInstallMarkdown(), {
		headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
	});
