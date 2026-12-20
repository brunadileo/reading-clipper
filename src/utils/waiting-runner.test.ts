import { afterEach, describe, test, expect, vi } from 'vitest';
import browser from './browser-polyfill';
import { closeRunTab, makeDeps, readFeedInWindow } from './waiting-runner';

describe('waiting-runner makeDeps', () => {
	test('wires the feed window reader so a 403 can open it', async () => {
		const deps = await makeDeps();
		expect(deps.readFeedInWindow).toBe(readFeedInWindow);
	});
});

describe('where a page is opened to be read', () => {
	const api = browser as any;
	const getURL = api.runtime.getURL;
	const added = ['create', 'hide', 'remove', 'get', 'update'];
	const onUpdated = api.tabs.onUpdated;
	const url = 'https://news.example.com/story';
	afterEach(async () => { await closeRunTab(); api.runtime.getURL = getURL; delete api.windows; for (const name of added) delete api.tabs[name]; api.tabs.onUpdated = onUpdated; });

	/** A browser that can hide tabs, as Firefox does with the permission. `hides`: whether it agrees. */
	function firefox(hides: boolean) {
		const did: string[] = [];
		// Every page ends up somewhere the clipper must not read, so a visit ends once it has loaded.
		// Firefox gives no address for a blank page.
		const page = { status: 'complete', url: undefined as string | undefined, hidden: false };
		let last = 6;
		const listeners = new Set<Function>();
		const loaded = (id: number) => { for (const fn of [...listeners]) fn(id, { status: 'complete' }, { ...page }); };
		api.tabs.onUpdated = { addListener: (fn: Function) => { listeners.add(fn); }, removeListener: (fn: Function) => { listeners.delete(fn); } };
		api.runtime.getURL = (path: string) => `moz-extension://id/${path}`;
		Object.assign(api.tabs, {
			create: vi.fn(async () => { did.push('tab opened'); page.url = undefined; return { id: ++last }; }),
			hide: vi.fn(async (id: number) => { did.push('tab hidden'); page.hidden = hides; return hides ? [id] : []; }),
			update: vi.fn(async (id: number, to: { url: string }) => {
				did.push(to.url);
				// The blank page still reports in after the next one was asked for.
				loaded(id);
				if (to.url === 'about:blank') page.url = undefined;
				else setTimeout(() => { page.url = 'http://localhost/'; loaded(id); }, 5);
			}),
			remove: vi.fn(async () => { did.push('tab closed'); }),
			get: vi.fn(async () => ({ ...page })),
		});
		api.windows = { create: vi.fn(async () => { did.push('window opened'); return {}; }) };
		return { did, page, listeners };
	}
	const next = 'https://news.example.com/next';

	test('one hidden tab serves every page of a run, blank in between, and closes with the run', async () => {
		const { did } = firefox(true);
		const deps = await makeDeps();
		expect(await deps.openForExtraction!(url)).toBeNull();
		expect(await deps.openForExtraction!(next)).toBeNull();
		expect(api.tabs.create).toHaveBeenCalledWith({ url: 'about:blank', active: false, muted: true });
		expect(did).toEqual(['tab opened', 'tab hidden', url, 'about:blank', next, 'about:blank']);
		await closeRunTab();
		expect(did.slice(-1)).toEqual(['tab closed']);
		await deps.openForExtraction!(url);
		expect(did.slice(-4)).toEqual(['tab opened', 'tab hidden', url, 'about:blank']);
	});
	for (const [name, spoil] of [
		['still shows the last page', (page: any) => { page.url = url; }],
		['was brought back into the tab bar', (page: any) => { page.hidden = false; }],
		['was closed', () => { api.tabs.get = vi.fn(api.tabs.get).mockRejectedValueOnce(new Error('no tab')); }],
	] as const) {
		test(`a new hidden tab when the one in use ${name}`, async () => {
			const { did, page } = firefox(true);
			const deps = await makeDeps();
			await deps.openForExtraction!(url);
			spoil(page);
			did.length = 0;
			await deps.openForExtraction!(next);
			expect(did).toEqual(['tab closed', 'tab opened', 'tab hidden', next, 'about:blank']);
		});
	}
	test('in a window when the browser will not hide the tab, which does not stay open', async () => {
		const { did } = firefox(false);
		await (await makeDeps()).openForExtraction!(url);
		expect(did).toEqual(['tab opened', 'tab hidden', 'tab closed', 'window opened']);
	});
	test('in a window when hiding fails', async () => {
		const { did } = firefox(true);
		api.tabs.hide = async () => { throw new Error('permission taken back'); };
		await (await makeDeps()).openForExtraction!(url);
		expect(did).toEqual(['tab opened', 'tab closed', 'window opened']);
	});
	test('waits for the page itself: not the blank one before it, nor the address alone', async () => {
		const { did, page, listeners } = firefox(true);
		api.tabs.update = async (_id: number, to: { url: string }) => { did.push(to.url); };
		const reading = (await makeDeps()).openForExtraction!(url);
		await vi.waitFor(() => expect(did).toContain(url));
		const report = (info: object) => { for (const fn of [...listeners]) fn(7, info, { ...page }); };
		report({ status: 'complete' });
		page.url = 'http://localhost/';
		report({ status: 'loading' });
		await new Promise((r) => setTimeout(r, 20));
		expect(did).toEqual(['tab opened', 'tab hidden', url]);
		report({ status: 'complete' });
		expect(await reading).toBeNull();
		expect(did.slice(-1)).toEqual(['about:blank']);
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
