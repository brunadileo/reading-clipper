import { afterEach, describe, test, expect, vi } from 'vitest';
import browser from './browser-polyfill';
import { makeDeps, readFeedInWindow } from './waiting-runner';

describe('waiting-runner makeDeps', () => {
	test('wires the feed window reader so a 403 can open it', async () => {
		const deps = await makeDeps();
		expect(deps.readFeedInWindow).toBe(readFeedInWindow);
	});
});

describe('the window a page is read in', () => {
	const api = browser as any;
	const getURL = api.runtime.getURL;
	afterEach(() => { api.runtime.getURL = getURL; delete api.windows; });

	for (const [name, base, how] of [
		['Firefox opens it minimized, as it cannot open one behind the others', 'moz-extension://id/', { state: 'minimized' }],
		['the others open it unfocused, then minimize it', 'chrome-extension://id/', { focused: false, state: 'normal' }],
	] as const) {
		test(name, async () => {
			api.runtime.getURL = (path: string) => base + path;
			const create = vi.fn(async () => ({}));
			api.windows = { create };
			const url = 'https://news.example.com/story';
			const deps = await makeDeps();
			expect(await deps.openForExtraction!(url)).toBeNull();
			expect(await deps.readFeedInWindow!(url)).toBeNull();
			expect(create.mock.calls).toEqual([[{ url, ...how }], [{ url, ...how }]]);
		});
	}
});
