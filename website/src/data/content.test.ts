import { expect, it } from 'bun:test';

import { capabilityColumns, harnesses } from './content';

it('gives every harness one cell per capability column', () => {
	for (const harness of harnesses) {
		expect(harness.capabilities).toHaveLength(capabilityColumns.length);
		expect(harness.capabilityLabels).toHaveLength(capabilityColumns.length);
	}
});

it('does not offer Antigravity kickoff', () => {
	const antigravity = harnesses.find((harness) => harness.name === 'Antigravity');
	expect(antigravity?.capabilities[6]).toBe('absent');
});
