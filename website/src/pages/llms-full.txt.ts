import type { APIRoute } from 'astro';

import { renderLlmsFull } from '../data/machine-docs';

export const GET: APIRoute = () =>
	new Response(renderLlmsFull(), {
		headers: { 'Content-Type': 'text/plain; charset=utf-8' },
	});
