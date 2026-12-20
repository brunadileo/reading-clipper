import { afterEach, describe, test, expect, vi } from 'vitest';
import browser from './browser-polyfill';
import { ReadGivenUp } from './waiting-finisher';
import { closeRunTab, fetchPage, initWaitingRunner, makeDeps, openedToRead, readArticle, runFinish } from './waiting-runner';

const BLANK = 'moz-extension://id/blank.html';
const PAGES = 'finish:hiddenPages';
// Nobody stops these runs.
const going = new AbortController().signal;

describe('what a site answers', () => {
	afterEach(() => vi.unstubAllGlobals());
	const answer = async (headers: Record<string, string>, status = 200) => {
		vi.stubGlobal('fetch', async () => new Response('x', { status, headers }));
		const { isFile, html } = await fetchPage('https://news.example.com/story');
		return { isFile, html };
	};
	test('a PDF or a download is a file, a page or an error is not', async () => {
		expect(await answer({ 'content-type': 'application/pdf' })).toEqual({ isFile: true, html: '' });
		expect(await answer({ 'content-type': 'text/html', 'content-disposition': 'attachment; filename=a.html' })).toEqual({ isFile: true, html: 'x' });
		expect(await answer({ 'content-type': 'text/html; charset=utf-8' })).toEqual({ isFile: false, html: 'x' });
		expect(await answer({ 'content-type': 'application/json' }, 403)).toEqual({ isFile: false, html: '' });
	});
});

describe('the address a page is read at', () => {
	const api = browser as any;
	afterEach(() => { delete api.tabs.get; delete api.tabs.sendMessage; });
	/** The page stands on a public address when it is checked, and gives `pageUrl` with its text. */
	const read = (pageUrl: string | undefined, how: 'in the page' | 'in the background') => {
		api.tabs.get = async () => ({ url: 'https://news.example.com/story', title: 'T', status: 'complete' });
		api.tabs.sendMessage = async (_id: number, message: any) => message.action === 'ping' ? {} : { content: '<p>x</p>', markdown: 'x', pageUrl };
		vi.useFakeTimers();
		const reading = readArticle({ tabId: 1, loaded: async () => {}, close: async () => {} }, how);
		return vi.advanceTimersByTimeAsync(1500).then(() => reading).finally(() => vi.useRealTimers());
	};
	test('a page that moved to this network after the check gives nothing, in every browser', async () => {
		for (const how of ['in the page', 'in the background'] as const) {
			expect(await read('http://192.168.1.1/', how)).toBeNull();
			expect(await read('https://localhost/', how)).toBeNull();
			expect(await read(undefined, how)).toBeNull();
		}
	});
	test('one that moved to another public page is read', async () => {
		expect(await read('https://news.example.com/story?full', 'in the page')).toEqual({ text: 'x', title: 'T', pageHtml: '' });
	});
});

describe('where a page is opened to be read', () => {
	const api = browser as any;
	const getURL = api.runtime.getURL;
	const added = ['create', 'hide', 'remove', 'get', 'update', 'query'];
	const onUpdated = api.tabs.onUpdated;
	const url = 'https://news.example.com/story';
	const local = { ...api.storage.local };
	afterEach(async () => { await closeRunTab(); delete api.storage.local.remove; Object.assign(api.storage.local, local); api.runtime.getURL = getURL; delete api.windows; for (const name of added) delete api.tabs[name]; api.tabs.onUpdated = onUpdated; });

	/** A browser that can hide tabs, as Firefox does with the permission. `hides`: whether it agrees. */
	function firefox(hides: boolean) {
		const did: string[] = [];
		// Every page ends up somewhere the clipper must not read, so a visit ends once it has loaded.
		const page = { status: 'complete', url: undefined as string | undefined, hidden: false };
		const saved: Record<string, any> = {};
		Object.assign(api.storage.local, {
			get: async (key: string) => ({ [key]: saved[key] }),
			set: async (values: object) => { Object.assign(saved, values); },
			remove: async (key: string) => { delete saved[key]; },
		});
		let last = 6;
		const listeners = new Set<Function>();
		const loaded = (id: number) => { for (const fn of [...listeners]) fn(id, { status: 'complete' }, { ...page }); };
		api.tabs.onUpdated = { addListener: (fn: Function) => { listeners.add(fn); }, removeListener: (fn: Function) => { listeners.delete(fn); } };
		api.runtime.getURL = (path: string) => `moz-extension://id/${path}`;
		Object.assign(api.tabs, {
			create: vi.fn(async () => { did.push('tab opened'); page.url = undefined; page.hidden = false; return { id: ++last }; }),
			hide: vi.fn(async (id: number) => { did.push('tab hidden'); page.hidden = hides; return hides ? [id] : []; }),
			update: vi.fn(async (id: number, to: { url?: string; muted?: boolean }) => {
				if (!to.url) { did.push(to.muted ? 'muted' : 'sound on'); return; }
				did.push(to.url);
				// The blank page still reports in after the next one was asked for.
				loaded(id);
				if (to.url === BLANK) page.url = BLANK;
				else if (to.url === 'about:blank') page.url = undefined;
				else setTimeout(() => { page.url = 'http://localhost/'; loaded(id); }, 5);
			}),
			remove: vi.fn(async () => { did.push('tab closed'); }),
			get: vi.fn(async () => ({ ...page })),
		});
		api.tabs.query = async () => [];
		const windows = [{ id: 1, focused: true, incognito: true }, { id: 2, focused: false, incognito: false }];
		api.windows = { create: vi.fn(async () => { did.push('window opened'); return {}; }), getAll: async () => windows };
		return { did, page, listeners, windows, saved };
	}
	const next = 'https://news.example.com/next';

	test('one hidden tab serves every page of a run, blank in between, and closes with the run', async () => {
		const { did } = firefox(true);
		const deps = await makeDeps(false, going);
		expect(await deps.openForExtraction!(url)).toBeNull();
		expect(await deps.openForExtraction!(next)).toBeNull();
		expect(api.tabs.create).toHaveBeenCalledWith({ url: BLANK, windowId: 2, active: false, muted: true });
		expect(did).toEqual(['tab opened', 'tab hidden', url, BLANK, next, BLANK]);
		await closeRunTab();
		expect(did.slice(-2)).toEqual(['about:blank', 'tab closed']);
		await deps.openForExtraction!(url);
		expect(did.slice(-4)).toEqual(['tab opened', 'tab hidden', url, BLANK]);
	});
	test('the hidden tab is known as one opened to read, for as long as the run has it', async () => {
		firefox(true);
		await (await makeDeps(false, going)).openForExtraction!(url);
		const ours = { id: (await api.tabs.create.mock.results[0].value).id } as any;
		expect([(await openedToRead())(ours), (await openedToRead())({ id: 99 } as any)]).toEqual([true, false]);
		await closeRunTab();
		expect((await openedToRead())(ours)).toBe(false);
	});
	for (const [name, spoil] of [
		['still shows the last page', (page: any) => { page.url = url; }],
		['was closed', () => { api.tabs.get = vi.fn(api.tabs.get).mockRejectedValueOnce(new Error('no tab')); }],
	] as const) {
		test(`a new hidden tab when the one in use ${name}`, async () => {
			const { did, page } = firefox(true);
			const deps = await makeDeps(false, going);
			await deps.openForExtraction!(url);
			spoil(page);
			did.length = 0;
			await deps.openForExtraction!(next);
			expect(did.filter((d) => !['tab closed', 'sound on', 'about:blank'].includes(d))).toEqual(['tab opened', 'tab hidden', next, BLANK]);
		});
	}
	test('a tab brought into view is left alone, and the next page gets a new one', async () => {
		const { did, page } = firefox(true);
		const deps = await makeDeps(false, going);
		await deps.openForExtraction!(url);
		page.hidden = false;
		did.length = 0;
		await deps.openForExtraction!(next);
		expect(did).toEqual(['sound on', 'tab opened', 'tab hidden', next, BLANK]);
	});
	test('a tab brought into view while it is read: nothing is sent, and it stays as it is', async () => {
		const { did, page } = firefox(true);
		const go = api.tabs.update;
		api.tabs.update = async (...args: unknown[]) => { await go(...args); page.hidden = false; };
		await expect((await makeDeps(false, going)).openForExtraction!(url)).rejects.toThrow(ReadGivenUp);
		api.tabs.update = go;
		await closeRunTab();
		expect(did).toEqual(['tab opened', 'tab hidden', url, 'sound on']);
	});
	test('with only private windows or none, an automatic run waits and a press may open a window', async () => {
		const { did, windows } = firefox(true);
		windows.pop();
		const deps = await makeDeps(false, going);
		expect(await deps.hasWindow!()).toBe(false);
		await expect(deps.openForExtraction!(url)).rejects.toThrow(ReadGivenUp);
		expect(did).toEqual([]);
		await (await makeDeps(true, going)).openForExtraction!(url);
		expect(did).toEqual(['window opened']);
	});
	test('remembers its addresses for the length of the run, the one it was sent on to included', async () => {
		const { saved } = firefox(true);
		await (await makeDeps(false, going)).openForExtraction!(url);
		expect(saved[PAGES]).toEqual([BLANK, url, 'http://localhost/']);
		await closeRunTab();
		expect(saved[PAGES]).toBeUndefined();
	});
	test('a tab that came back with the browser is closed, the reader\'s own are not', async () => {
		const { saved } = firefox(true);
		saved[PAGES] = [BLANK, url];
		const id = api.runtime.id;
		api.runtime.id = 'clipper';
		const mutedInfo = { muted: true, extensionId: 'clipper' };
		let tabs: object[] = [];
		api.tabs.query = vi.fn(async () => tabs);
		// At the start the browser may not have brought them back yet.
		vi.stubGlobal('chrome', { runtime: { getManifest: () => ({ background: { scripts: ['background.js'] } }) } });
		initWaitingRunner();
		await vi.waitFor(() => expect(api.tabs.query).toHaveBeenCalled());
		vi.unstubAllGlobals();
		expect(saved[PAGES]).toEqual([BLANK, url]);
		tabs = [{ id: 30, url, mutedInfo }, { id: 31, url: next, mutedInfo }, { id: 32, url: BLANK, mutedInfo }, { id: 33, url }, { id: 34, url, mutedInfo: { muted: true, extensionId: 'other' } }];
		await runFinish('poll', going);
		api.runtime.id = id;
		expect(api.tabs.remove.mock.calls).toEqual([[30], [32]]);
		expect(saved[PAGES]).toBeUndefined();
	});
	test('in a window when the browser will not hide the tab, which does not stay open', async () => {
		const { did } = firefox(false);
		await (await makeDeps(false, going)).openForExtraction!(url);
		expect(did).toEqual(['tab opened', 'tab hidden', 'tab closed', 'window opened']);
	});
	test('in a window when hiding fails', async () => {
		const { did } = firefox(true);
		api.tabs.hide = async () => { throw new Error('permission taken back'); };
		await (await makeDeps(false, going)).openForExtraction!(url);
		expect(did).toEqual(['tab opened', 'tab closed', 'window opened']);
	});
	test('waits for the page itself: not the blank one before it, nor the address alone', async () => {
		const { did, page, listeners } = firefox(true);
		api.tabs.update = async (_id: number, to: { url: string }) => { did.push(to.url); };
		const reading = (await makeDeps(false, going)).openForExtraction!(url);
		await vi.waitFor(() => expect(did).toContain(url));
		const report = (info: object) => { for (const fn of [...listeners]) fn(7, info, { ...page }); };
		report({ status: 'complete' });
		page.url = 'http://localhost/';
		report({ status: 'loading' });
		await new Promise((r) => setTimeout(r, 20));
		expect(did).toEqual(['tab opened', 'tab hidden', url]);
		report({ status: 'complete' });
		expect(await reading).toBeNull();
		expect(did.slice(-1)).toEqual([BLANK]);
	});

	test('Zen, every window shows all tabs: reads the one it opened, closes the window and then the copy of that one', async () => {
		const { did } = firefox(false);
		delete api.tabs.hide;
		const ours = 'http://localhost/';
		// The reader has tab 1, and opens tab 4 during the read.
		let tabs = [{ id: 1, windowId: 2, url: ours }];
		api.tabs.query = async () => tabs;
		api.tabs.get = vi.fn(async (id: number) => ({ status: 'complete', ...tabs.find((tab) => tab.id === id) }));
		api.windows.create = async () => {
			tabs = [...tabs, { id: 20, windowId: 9, url: ours }, { id: 21, windowId: 9, url: ours }, { id: 3, windowId: 2, url: '' }, { id: 4, windowId: 2, url: next }];
			return { id: 9, tabs: [{ id: 20, active: false }, { id: 21, active: true }] };
		};
		api.windows.update = async () => {};
		api.windows.remove = async (id: number) => {
			did.push('window closed');
			tabs = tabs.filter((tab) => tab.windowId !== id).map((tab) => (tab.id === 3 ? { ...tab, url: ours } : tab));
		};
		api.tabs.remove = async (id: number) => { did.push(`tab ${id} closed`); };
		await (await makeDeps(false, going)).openForExtraction!(url);
		expect(api.tabs.get.mock.calls[0]).toEqual([21]);
		expect(api.tabs.get).not.toHaveBeenCalledWith(20);
		expect(did).toEqual(['window closed', 'tab 3 closed']);
	});

	for (const [name, base, how] of [
		['Firefox without the permission opens a minimized window, as it cannot open one behind the others', 'moz-extension://id/', { state: 'minimized', incognito: false }],
		['the others open an unfocused window, then minimize it', 'chrome-extension://id/', { focused: false, state: 'normal' }],
	] as const) {
		test(name, async () => {
			api.runtime.getURL = (path: string) => base + path;
			const create = vi.fn(async () => ({}));
			api.windows = { create, getAll: async () => [{ id: 1, focused: true, incognito: false }] };
			const deps = await makeDeps(false, going);
			api.tabs.query = async () => [];
			expect(await deps.openForExtraction!(url)).toBeNull();
			expect(await deps.readFeedInWindow!(url)).toBeNull();
			expect(create.mock.calls).toEqual([[{ url, ...how }], [{ url, ...how }]]);
		});
	}
});

describe('two runs that finish saves', () => {
	const api = browser as any;
	const get = api.storage.local.get;
	const contains = api.permissions?.contains;
	afterEach(() => { vi.unstubAllGlobals(); api.storage.local.get = get; if (api.permissions) api.permissions.contains = contains; });

	test('a sync waits for the 5 minute check and then runs; a check does not wait', async () => {
		api.storage.local.get = async () => ({ readingToken: 'a-token', readingCaptureUrl: 'https://reader.example.com/api/capture' });
		api.permissions = { ...api.permissions, contains: async () => true };
		const asked: unknown[] = [];
		const answers: Array<() => void> = [];
		vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
			asked.push(JSON.parse(String(init.body)).codes.length);
			await new Promise<void>((resolve) => { answers.push(resolve); });
			return new Response('{"items":[]}', { status: 200 });
		});
		const check = runFinish('poll', going);
		await vi.waitFor(() => expect(asked).toEqual([2]));
		const sync = runFinish('alarm', going);
		expect((await runFinish('poll', going)).skipped).toBe('busy');
		expect(asked).toEqual([2]);
		answers[0]();
		expect((await check).skipped).toBeNull();
		await vi.waitFor(() => expect(asked).toEqual([2, 3]));
		answers[1]();
		expect((await sync).skipped).toBeNull();
	});
});
