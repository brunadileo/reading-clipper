import { afterEach, describe, test, expect, vi } from 'vitest';
import browser from './browser-polyfill';
import { makeDeps, readFeedInWindow } from './waiting-runner';

describe('waiting-runner makeDeps', () => {
	test('wires the feed window reader so a 403 can open it', async () => {
		const deps = await makeDeps();
		expect(deps.readFeedInWindow).toBe(readFeedInWindow);
	});
});

describe('where a page is opened to be read', () => {
	const api = browser as any;
	const getURL = api.runtime.getURL;
	const added = ['create', 'hide', 'remove', 'get'];
	const onUpdated = api.tabs.onUpdated;
	const url = 'https://news.example.com/story';
	afterEach(() => { api.runtime.getURL = getURL; delete api.windows; for (const name of added) delete api.tabs[name]; api.tabs.onUpdated = onUpdated; });

	/** A browser that can hide tabs, as Firefox does with the permission. `hides`: whether it agrees. */
	function firefox(hides: boolean) {
		const did: string[] = [];
		api.runtime.getURL = (path: string) => `moz-extension://id/${path}`;
		Object.assign(api.tabs, {
			create: vi.fn(async () => { did.push('tab opened'); return { id: 7 }; }),
			hide: vi.fn(async (id: number) => { did.push('tab hidden'); return hides ? [id] : []; }),
			remove: vi.fn(async () => { did.push('tab closed'); }),
			// A page it must not read: the visit ends right after opening.
			get: vi.fn(async () => ({ status: 'complete', url: 'http://localhost/' })),
		});
		api.windows = { create: vi.fn(async () => { did.push('window opened'); return {}; }) };
		return did;
	}
	test('in a hidden tab where the browser can hide one, and the tab is closed after', async () => {
		const did = firefox(true);
		expect(await (await makeDeps()).openForExtraction!(url)).toBeNull();
		expect(api.tabs.create).toHaveBeenCalledWith({ url, active: false, muted: true });
		expect(did).toEqual(['tab opened', 'tab hidden', 'tab closed']);
	});
	test('in a window when the browser will not hide the tab, which does not stay open', async () => {
		const did = firefox(false);
		await (await makeDeps()).openForExtraction!(url);
		expect(did).toEqual(['tab opened', 'tab hidden', 'tab closed', 'window opened']);
	});
	test('in a window when hiding fails', async () => {
		const did = firefox(true);
		api.tabs.hide = async () => { throw new Error('permission taken back'); };
		await (await makeDeps()).openForExtraction!(url);
		expect(did).toEqual(['tab opened', 'tab closed', 'window opened']);
	});

	test('the blank page a new Firefox tab starts as is not taken for the article', async () => {
		const did = firefox(true);
		let page = { status: 'complete', url: 'about:blank' };
		api.tabs.get = async () => page;
		let update: ((id: number, info: object, tab: object) => void) | undefined;
		api.tabs.onUpdated = { addListener: (fn: typeof update) => { update = fn; }, removeListener: () => { update = undefined; } };
		const read = (await makeDeps()).openForExtraction!(url);
		await vi.waitFor(() => expect(update).toBeDefined());
		update!(7, { status: 'complete' }, page);
		await new Promise((r) => setTimeout(r, 20));
		expect(did).toEqual(['tab opened', 'tab hidden']);
		page = { status: 'complete', url: 'http://localhost/' };
		update!(7, { status: 'complete' }, page);
		expect(await read).toBeNull();
		expect(did).toEqual(['tab opened', 'tab hidden', 'tab closed']);
	});

	for (const [name, base, how] of [
		['Firefox without the permission opens a minimized window, as it cannot open one behind the others', 'moz-extension://id/', { state: 'minimized' }],
		['the others open an unfocused window, then minimize it', 'chrome-extension://id/', { focused: false, state: 'normal' }],
	] as const) {
		test(name, async () => {
			api.runtime.getURL = (path: string) => base + path;
			const create = vi.fn(async () => ({}));
			api.windows = { create };
			const deps = await makeDeps();
			expect(await deps.openForExtraction!(url)).toBeNull();
			expect(await deps.readFeedInWindow!(url)).toBeNull();
			expect(create.mock.calls).toEqual([[{ url, ...how }], [{ url, ...how }]]);
		});
	}
});
