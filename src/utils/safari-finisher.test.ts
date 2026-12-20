import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FINISH_KEY, type FinishState } from './waiting-finisher';

const h = vi.hoisted(() => ({ api: {} as any }));
vi.mock('./browser-polyfill', () => ({ default: h.api }));

const ID = 'safari-web-extension://own';
const TAB_KEY = 'finish:openTabId';
const TOLD_KEY = 'finish:toldAt';
const OWN_PAGE = { id: 'own', url: `${ID}/popup.html` };
const SITE_TAB = { id: 'own', url: 'https://lazyreader.app/waiting', tab: { url: 'https://lazyreader.app/waiting' } };

type Waiting = { id: string; url: string };
const waits = (n: number): Waiting[] => Array.from({ length: n }, (_, i) => ({ id: `w${i + 1}`, url: `https://news.example.com/${i + 1}` }));

/** Safari with the app behind it. Everything that happens is written down in `did`. */
function safari(opts: { waiting?: Waiting[]; saved?: Partial<FinishState>; signedIn?: boolean; session?: Record<string, unknown>; alarm?: boolean; permissions?: string[]; told?: boolean } = {}) {
	const did: string[] = [];
	const sent: any[] = [];
	// The popup told long ago what will happen, unless `told` is false.
	const local: Record<string, any> = { ...(opts.saved ? { [FINISH_KEY]: opts.saved } : {}), ...(opts.told === false ? {} : { [TOLD_KEY]: 1 }) };
	const session: Record<string, any> = { ...opts.session };
	const tabs = new Map<number, { id: number; url: string; status: string; active: boolean }>([[1, { id: 1, url: 'https://open.example.com/', status: 'complete', active: true }]]);
	const heard: Record<string, Function[]> = {};
	const event = (name: string) => ({
		addListener: (fn: Function) => { (heard[name] ??= []).push(fn); },
		removeListener: (fn: Function) => { heard[name] = (heard[name] ?? []).filter((f) => f !== fn); },
	});
	const tell = (name: string, ...args: unknown[]) => (heard[name] ?? []).map((fn) => fn(...args));
	const world = {
		did, sent, local, session, tabs, tell, heard,
		waiting: opts.waiting ?? [],
		windows: [{ id: 5, focused: true, incognito: false }],
		// What a request from the background gets, and where the tab of an address ends up.
		answer: (_url: string) => new Response('signed out', { status: 200, headers: { 'content-type': 'text/html' } }),
		landsOn: (url: string) => url,
		refused: [] as string[],
		allSites: true,
		whileRead: (_tabId: number) => {},
		page: (url: string) => ({ content: '<p>x</p>', markdown: `The text of ${url}`, pageHtml: '<p>page</p>', pageUrl: url }) as any,
		reply: (message: any): any => {
			if (message.type === 'status') return { connected: opts.signedIn ?? true };
			if (message.type === 'waiting') return { ok: true, status: 200, data: { items: world.waiting.filter((w) => !message.body.skip?.includes(w.id)).map((w) => ({ ...w, title: '', code: 'needs_text' })) } };
			return { ok: true, status: 200, data: { ok: true } };
		},
		texts: () => sent.filter((m) => m.type === 'provide').map((m) => m.body),
		lists: () => sent.filter((m) => m.type === 'waiting').map((m) => m.body),
		message: (request: unknown, sender: unknown) => new Promise<any>((resolve) => { if (!tell('message', request, sender, resolve).includes(true)) resolve('not taken'); }),
	};
	const scripted = new Set<number>();
	let last = 10;
	Object.assign(h.api, {
		runtime: {
			id: 'own', getURL: (path: string) => `${ID}/${path}`, onMessage: event('message'), getPlatformInfo: async () => ({}),
			sendNativeMessage: async (_id: string, message: any) => { sent.push(message); return world.reply(message); },
		},
		storage: { local: { get: async (key: string) => ({ [key]: local[key] }), set: async (v: object) => { Object.assign(local, structuredClone(v)); }, remove: async (key: string) => { delete local[key]; } } },
		permissions: { contains: async ({ origins }: { origins: string[] }) => world.allSites && !origins.some((o) => world.refused.includes(o)), onAdded: event('access') },
		alarms: { get: async () => (opts.alarm ? {} : undefined), create: (name: string, how: object) => { did.push(`alarm ${name} ${JSON.stringify(how)}`); }, onAlarm: event('alarm') },
		windows: { getAll: async () => world.windows },
		action: { setBadgeText: async ({ text }: { text: string }) => { did.push(`mark ${text}`); } },
		scripting: { executeScript: async ({ target }: any) => { scripted.add(target.tabId); return []; } },
		tabs: {
			onUpdated: event('updated'), onActivated: event('activated'),
			create: async (how: any) => {
				const tab = { id: ++last, url: world.landsOn(how.url), status: 'complete', active: how.active };
				tabs.set(tab.id, tab);
				did.push(`open ${how.url}${how.active ? ' in front' : ''}${how.muted ? ' muted' : ''} in window ${how.windowId}`);
				return tab;
			},
			get: async (id: number) => { const tab = tabs.get(id); if (!tab) throw new Error('no tab'); return { ...tab, url: world.refused.some((o) => tab.url.startsWith(o.slice(0, -1))) ? undefined : tab.url, title: 'A title' }; },
			update: async (id: number, to: object) => { did.push(`update ${id} ${JSON.stringify(to)}`); },
			remove: async (id: number) => { if (!tabs.delete(id)) throw new Error('no tab'); did.push(`close ${id}`); },
			sendMessage: async (id: number, message: any) => {
				// Nobody listens there yet: no error, only no answer.
				if (!scripted.has(id)) return undefined;
				if (message.action === 'ping') return {};
				world.whileRead(id);
				return message.asMarkdown ? world.page(tabs.get(id)?.url ?? '') : { content: '<p>x</p>' };
			},
		},
	});
	const manifest = { permissions: opts.permissions ?? ['nativeMessaging', 'alarms'], background: { service_worker: 'background.js' } };
	vi.stubGlobal('chrome', { runtime: { getManifest: () => manifest }, storage: { session: {
		get: async (key: string) => ({ [key]: session[key] }), set: async (v: object) => { Object.assign(session, v); }, remove: async (key: string) => { delete session[key]; },
	} } });
	vi.stubGlobal('fetch', async (url: string) => world.answer(String(url)));
	return world;
}

const load = async () => (await import('./safari-finisher'));
/** Lets everything that waits for time go on, and gives the result. */
async function soon<T>(p: Promise<T>): Promise<T> {
	let done = false;
	void p.then(() => { done = true; }, () => { done = true; });
	for (let i = 0; i < 600 && !done; i++) await vi.advanceTimersByTimeAsync(250);
	return p;
}

beforeEach(() => {
	vi.resetModules();
	vi.stubGlobal('SAFARI_APP', true);
	vi.useFakeTimers({ now: 1_000_000_000 });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('an automatic check in Safari on the Mac', () => {
	it('reads a save in a muted tab behind the open one, closes it and lets the app send the text', async () => {
		const w = safari({ waiting: waits(1), saved: { enabled: true } });
		await soon((await load()).checkWaiting());
		expect(w.did).toEqual(['open https://news.example.com/1 muted in window 5', 'close 11']);
		expect(w.texts()).toEqual([{ item_id: 'w1', text: 'The text of https://news.example.com/1', title: 'A title', html: '<p>page</p>', html_cleaned: 1 }]);
		expect(w.lists()).toEqual([{ codes: ['needs_text'] }]);
		expect(w.session).toEqual({});
	});
	it('reads three at most, one tab after the other', async () => {
		const { SAFARI_TABS_PER_CHECK } = await import('./safari-finish-options');
		const w = safari({ waiting: waits(SAFARI_TABS_PER_CHECK + 2), saved: { enabled: true } });
		await soon((await load()).checkWaiting());
		expect(w.texts()).toHaveLength(SAFARI_TABS_PER_CHECK);
		expect(w.did.map((d) => d.split(' ')[0])).toEqual(Array(SAFARI_TABS_PER_CHECK).fill(['open', 'close']).flat());
	});
	it('is on from the moment access is given, when nobody touched the switch', async () => {
		const w = safari({ waiting: waits(1) });
		w.allSites = false;
		(await load()).initSafariFinisher();
		// An hour of reading without access: the app is not even asked.
		for (let i = 0; i < 12; i++) {
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			w.tell('alarm', { name: 'waiting-saves-check' });
			w.tell('updated', 1, { status: 'complete' });
		}
		await vi.advanceTimersByTimeAsync(1000);
		expect([w.sent, w.did.filter((d) => d.startsWith('open'))]).toEqual([[], []]);
		// Access given in Safari's own settings may come without a word. The next page is enough.
		w.allSites = true;
		w.tell('updated', 1, { status: 'complete' });
		await vi.advanceTimersByTimeAsync(10_000);
		expect(w.texts()).toHaveLength(1);
	});
	it('does nothing after someone turned it off', async () => {
		const w = safari({ waiting: waits(1), saved: { enabled: false } });
		await soon((await load()).checkWaiting());
		expect(w.sent).toEqual([]);
	});
	it('does not ask without access to every website, without a sign-in or without a window that is not private', async () => {
		for (const change of [
			(w: any) => { w.allSites = false; },
			(w: any) => { w.reply = () => ({ connected: false }); },
			(w: any) => { w.reply = () => { throw new Error('no app'); }; },
			(w: any) => { w.windows = [{ id: 5, focused: true, incognito: true }]; },
		]) {
			vi.resetModules();
			const w = safari({ waiting: waits(1), saved: { enabled: true } });
			change(w);
			await soon((await load()).checkWaiting());
			expect([w.lists(), w.did]).toEqual([[], []]);
		}
	});
	it('a check that begins within 4 minutes of the last one is left out', async () => {
		const w = safari({ saved: { enabled: true } });
		const { checkWaiting } = await load();
		await soon(checkWaiting());
		await soon(checkWaiting());
		expect(w.lists()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(4 * 60_000);
		await soon(checkWaiting());
		expect(w.lists()).toHaveLength(2);
		await soon(checkWaiting('now'));
		expect(w.lists()).toHaveLength(3);
	});
});

describe('what is not read in a tab', () => {
	const tried = async (w: ReturnType<typeof safari>) => {
		await soon((await load()).checkWaiting());
		return { opened: w.did.filter((d) => d.startsWith('open')).length, sent: w.texts().length, failures: w.local[FINISH_KEY].attempts };
	};
	const page = (status: number, type = 'text/html') => () => new Response('x', { status, headers: { 'content-type': type } });
	it('one that looks gone, a file or on this computer without a sign-in: no tab, and no failed try', async () => {
		for (const answer of [page(404), page(410), page(200, 'application/pdf'), () => Object.defineProperty(page(200)(), 'url', { value: 'http://localhost/admin' })]) {
			vi.resetModules();
			const w = safari({ waiting: waits(1), saved: { enabled: true } });
			w.answer = answer;
			expect(await tried(w)).toEqual({ opened: 0, sent: 0, failures: {} });
		}
	});
	it('but one that refuses the background, or does not answer it, is opened', async () => {
		for (const answer of [page(401), page(403), page(503), () => { throw new Error('offline'); }]) {
			vi.resetModules();
			const w = safari({ waiting: waits(1), saved: { enabled: true } });
			w.answer = answer;
			expect(await tried(w)).toEqual({ opened: 1, sent: 1, failures: {} });
		}
	});
	it('a tab that ends up on this computer is closed without a word of it sent', async () => {
		const w = safari({ waiting: waits(1), saved: { enabled: true } });
		w.landsOn = () => 'http://localhost/admin';
		expect(await tried(w)).toEqual({ opened: 1, sent: 0, failures: { w1: 1 } });
		expect(w.tabs.size).toBe(1);
	});
	it('a page that moves itself to this network after the address was checked is not sent', async () => {
		for (const to of ['http://192.168.1.1/', 'https://localhost./']) {
			vi.resetModules();
			const w = safari({ waiting: waits(1), saved: { enabled: true } });
			w.whileRead = (tabId) => { w.tabs.get(tabId)!.url = to; };
			expect(await tried(w)).toEqual({ opened: 1, sent: 0, failures: { w1: 1 } });
			expect(w.tabs.size).toBe(1);
		}
	});
	it('a page that leads to a site Safari was told to refuse: nothing is sent, and that is no failed try', async () => {
		for (const move of [(w: any) => { w.landsOn = () => 'https://refused.example.com/a'; }, (w: any) => { w.whileRead = (id: number) => { w.tabs.get(id).url = 'https://refused.example.com/a'; }; }]) {
			vi.resetModules();
			const w = safari({ waiting: waits(1), saved: { enabled: true } });
			w.refused = ['https://refused.example.com/*'];
			move(w);
			expect(await tried(w)).toEqual({ opened: 1, sent: 0, failures: {} });
			expect(w.tabs.size).toBe(1);
		}
	});
	it('a site that Safari was told to refuse is left alone, and that is no failed try', async () => {
		const w = safari({ waiting: waits(1), saved: { enabled: true } });
		w.refused = ['https://news.example.com/*'];
		expect(await tried(w)).toEqual({ opened: 0, sent: 0, failures: {} });
	});
});

describe('the tab a page is read in', () => {
	it('is the reader\'s once they look at it: it stays, with its sound, and nothing is sent', async () => {
		const w = safari({ waiting: waits(1), saved: { enabled: true } });
		// They are back at their own tab before the page was read to the end.
		w.whileRead = (tabId) => { w.tell('activated', { tabId }); w.tell('activated', { tabId: 1 }); };
		await soon((await load()).checkWaiting());
		expect(w.did).toEqual(['open https://news.example.com/1 muted in window 5', 'update 11 {"muted":false}']);
		expect(w.texts()).toEqual([]);
		expect(w.local[FINISH_KEY].attempts).toEqual({});
		// Nor would the next start of the background close it.
		expect(w.session).toEqual({});
		expect(w.heard.activated).toEqual([]);
	});
	it('closed by the reader: nothing is sent, and that is no failed try', async () => {
		const w = safari({ waiting: waits(1), saved: { enabled: true } });
		w.whileRead = (tabId) => { w.tabs.delete(tabId); };
		await soon((await load()).checkWaiting());
		expect([w.texts(), w.local[FINISH_KEY].attempts, w.session]).toEqual([[], {}, {}]);
	});
	it('is closed when the page cannot be read', async () => {
		const w = safari({ waiting: waits(1), saved: { enabled: true } });
		w.page = () => ({ success: false });
		await soon((await load()).checkWaiting());
		expect(w.tabs.size).toBe(1);
		expect(w.local[FINISH_KEY].attempts).toEqual({ w1: 1 });
	});
	it('is closed at the next start when the background stopped in the middle, unless someone looks at it', async () => {
		for (const active of [false, true]) {
			vi.resetModules();
			const w = safari({ session: { [TAB_KEY]: 7 } });
			w.tabs.set(7, { id: 7, url: 'https://news.example.com/1', status: 'complete', active });
			(await load()).initSafariFinisher();
			await vi.advanceTimersByTimeAsync(1000);
			expect([w.tabs.has(7), w.session]).toEqual([active, {}]);
		}
	});
});

describe('a tab left by a background that stopped', () => {
	const left = () => {
		const w = safari({ session: { [TAB_KEY]: 7 } });
		w.tabs.set(7, { id: 7, url: 'https://news.example.com/1', status: 'complete', active: false });
		return w;
	};
	it('stays when it was clicked, also when that click is what started the background', async () => {
		const w = left();
		(await load()).initSafariFinisher();
		// They looked at it and went on to another tab.
		w.tell('activated', { tabId: 7 });
		w.tell('activated', { tabId: 1 });
		await vi.advanceTimersByTimeAsync(1000);
		expect([w.tabs.has(7), w.session, w.did.filter((d) => d.startsWith('update'))]).toEqual([true, {}, ['update 7 {"muted":false}']]);
	});
	it('is forgotten when it is clicked later, so that no later start closes it', async () => {
		const w = left();
		w.session[TAB_KEY] = undefined;
		(await load()).initSafariFinisher();
		await vi.advanceTimersByTimeAsync(1000);
		w.session[TAB_KEY] = 7;
		w.tell('activated', { tabId: 1 });
		await vi.advanceTimersByTimeAsync(10);
		expect(w.session).toEqual({ [TAB_KEY]: 7 });
		w.tell('activated', { tabId: 7 });
		await vi.advanceTimersByTimeAsync(10);
		expect(w.session).toEqual({});
	});
});

describe('the notice before the first tab', () => {
	it('until the popup has told, no tab opens and the app is not asked; the button gets a mark', async () => {
		const w = safari({ waiting: waits(1), told: false });
		const { checkWaiting, initSafariFinisher } = await load();
		initSafariFinisher();
		await soon(checkWaiting());
		await soon(checkWaiting('now'));
		expect(await w.message({ action: 'finishReady' }, SITE_TAB)).toEqual({ ready: false });
		expect(await soon(w.message({ action: 'finishNow' }, SITE_TAB))).toMatchObject({ result: { skipped: 'no-access' } });
		expect([w.sent, w.did.filter((d) => !d.startsWith('alarm'))]).toEqual([[], ['mark 1', 'mark 1']]);
		// The popup tells. The first tab comes minutes later, so there is time to turn it off.
		w.local[TOLD_KEY] = Date.now();
		expect(await w.message({ action: 'finishReady' }, SITE_TAB)).toEqual({ ready: true });
		await soon(checkWaiting());
		expect(w.sent).toEqual([]);
		await vi.advanceTimersByTimeAsync(4 * 60_000);
		await soon(checkWaiting());
		expect(w.texts()).toHaveLength(1);
	});
	it('no mark without access or with the switch off', async () => {
		for (const [saved, allSites] of [[undefined, false], [{ enabled: false }, true]] as const) {
			vi.resetModules();
			const w = safari({ told: false, saved });
			w.allSites = allSites;
			await soon((await load()).checkWaiting());
			expect(w.did).toEqual([]);
		}
	});
	it('access given minutes after the notice keeps the gap; access that comes with the switch does not', async () => {
		const w = safari({ waiting: waits(1), saved: { enabled: false } });
		w.local[TOLD_KEY] = Date.now();
		(await load()).initSafariFinisher();
		w.tell('access', {});
		await vi.advanceTimersByTimeAsync(10_000);
		expect(w.sent).toEqual([]);
		await w.message({ action: 'finishSetEnabled', enabled: true }, OWN_PAGE);
		await vi.advanceTimersByTimeAsync(30_000);
		const asked = w.lists().length;
		w.tell('access', {});
		await vi.advanceTimersByTimeAsync(10_000);
		expect(w.lists().length).toBe(asked + 1);
	});
	it('turning it on in the popup counts as told', async () => {
		const w = safari({ waiting: waits(1), told: false, saved: { enabled: false } });
		(await load()).initSafariFinisher();
		await w.message({ action: 'finishSetEnabled', enabled: true }, OWN_PAGE);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(w.texts()).toHaveLength(1);
	});
});

describe('what starts a check', () => {
	it('the alarm, a page that finished loading and access that was given', async () => {
		const w = safari({ saved: { enabled: true } });
		(await load()).initSafariFinisher();
		await vi.advanceTimersByTimeAsync(10);
		expect(w.did).toEqual(['alarm waiting-saves-check {"periodInMinutes":5}']);
		const after = async (name: string, ...args: unknown[]) => {
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			const before = w.lists().length;
			w.tell(name, ...args);
			await vi.advanceTimersByTimeAsync(1000);
			return w.lists().length - before;
		};
		expect(await after('alarm', { name: 'waiting-saves-check' })).toBe(1);
		expect(await after('alarm', { name: 'another' })).toBe(0);
		expect(await after('updated', 1, { status: 'loading' })).toBe(0);
		expect(await after('updated', 1, { status: 'complete' })).toBe(1);
		expect(await after('access', {})).toBe(1);
		// Not right after the notice, see below.
	});
	it('an alarm that is there already is not made again', async () => {
		const w = safari({ alarm: true });
		(await load()).initSafariFinisher();
		await vi.advanceTimersByTimeAsync(10);
		expect(w.did).toEqual([]);
	});
	it('nothing on the iPhone and iPad, whose manifest has no alarms', async () => {
		const w = safari({ permissions: ['nativeMessaging'], session: { [TAB_KEY]: 1 } });
		(await load()).initSafariFinisher();
		await vi.advanceTimersByTimeAsync(10);
		expect([w.did, w.heard]).toEqual([[], {}]);
	});
});

describe('messages', () => {
	it('the switch in the popup is kept and starts a check; no site can turn it', async () => {
		const w = safari({ saved: { enabled: false } });
		(await load()).initSafariFinisher();
		expect(await w.message({ action: 'finishSetEnabled', enabled: true }, SITE_TAB)).toBe('not taken');
		expect(await w.message({ action: 'finishSetEnabled', enabled: true }, OWN_PAGE)).toEqual({ ok: true });
		expect(w.local[FINISH_KEY].enabled).toBe(true);
		await vi.advanceTimersByTimeAsync(1000);
		expect(w.lists()).toHaveLength(1);
		await w.message({ action: 'finishSetEnabled', enabled: false }, OWN_PAGE);
		expect(w.local[FINISH_KEY].enabled).toBe(false);
	});
	it('"Finish now" on lazyreader.app reads more than a check does, with the switch off too; no other site may ask', async () => {
		const w = safari({ waiting: waits(5), saved: { enabled: false } });
		(await load()).initSafariFinisher();
		const other = { id: 'own', url: 'https://evil.example/', tab: { url: 'https://evil.example/' } };
		expect(await w.message({ action: 'finishNow' }, other)).toBe('not taken');
		expect(await soon(w.message({ action: 'finishNow' }, SITE_TAB))).toMatchObject({ ok: true, result: { finished: 5 } });
		expect(w.lists()).toEqual([{ codes: ['needs_text'], manual: true }]);
	});
	it('a second press while the first run goes is turned away; the next one after it is not', async () => {
		const w = safari({ waiting: waits(2) });
		// Nothing can be read, so every run would count a failure.
		w.page = () => ({ success: false });
		(await load()).initSafariFinisher();
		const press = () => w.message({ action: 'finishNow' }, SITE_TAB);
		const first = press();
		expect(await press()).toMatchObject({ ok: true, result: { skipped: 'busy' } });
		await vi.advanceTimersByTimeAsync(1000);
		expect(await press()).toMatchObject({ ok: true, result: { skipped: 'busy' } });
		expect(await soon(first)).toMatchObject({ result: { skipped: null, retryLater: 2 } });
		expect([w.lists().length, w.local[FINISH_KEY].attempts]).toEqual([1, { w1: 1, w2: 1 }]);
		expect(await soon(press())).toMatchObject({ result: { skipped: null } });
	});
	it('two presses while a check is going give one run after it', async () => {
		const w = safari({ waiting: waits(1), saved: { enabled: true } });
		const { checkWaiting, initSafariFinisher } = await load();
		initSafariFinisher();
		const check = checkWaiting();
		await vi.advanceTimersByTimeAsync(500);
		const answers = [w.message({ action: 'finishNow' }, SITE_TAB), w.message({ action: 'finishNow' }, SITE_TAB)];
		await soon(check);
		const results = await soon(Promise.all(answers));
		expect(results.map((r) => r.result.skipped)).toEqual([null, 'busy']);
		expect(w.lists().map((l) => !!l.manual)).toEqual([false, true]);
	});
	it('only lazyreader.app and the clipper learn whether a press would do anything', async () => {
		const w = safari();
		(await load()).initSafariFinisher();
		expect(await w.message({ action: 'finishReady' }, SITE_TAB)).toEqual({ ready: true });
		expect(await w.message({ action: 'finishReady' }, { id: 'own', url: 'https://evil.example/', tab: { url: 'https://evil.example/' } })).toBe('not taken');
		w.allSites = false;
		expect(await w.message({ action: 'finishReady' }, SITE_TAB)).toEqual({ ready: false });
	});
	it('"Finish now" without access opens no tab and does not ask the app', async () => {
		const w = safari({ waiting: waits(1) });
		w.allSites = false;
		(await load()).initSafariFinisher();
		expect(await soon(w.message({ action: 'finishNow' }, SITE_TAB))).toMatchObject({ result: { skipped: 'no-access' } });
		expect([w.sent, w.did.filter((d) => d.startsWith('open'))]).toEqual([[], []]);
	});
});
