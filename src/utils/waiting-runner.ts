// READ-181: browser wiring for the waiting-article finisher. Runs in the
// background worker only. Rules are in waiting-finisher.ts.
import browser from './browser-polyfill';
import { loadReadingSettings } from './storage-utils';
import { createWaitingApi } from './waiting-api';
import { isSafeFetchUrl } from './full-text-check';
import { FEED_WINDOW_CAP_MS, isCheckPageTitle, pickFeedText, type FeedTabSnapshot } from './feed-read';
import { isOwnPageSender, syncGoing } from './sync-schedule';
import { readYouTubeTranscript } from './youtube-transcript';
import { finishSupported } from './finish-support';
import { contentToMarkdown, extractHtml, releaseHtmlReader } from './html-reader';
import { stoppable } from './job-limit';
import { limitedFetch, limitedFetchText } from './limited-fetch';
import { withTimeout } from './with-timeout';
import {
	FINISH_ORIGINS, loadFinishState, nothingDone, ReadGivenUp, runFinisher, saveFinishState, MAX_HTML_BYTES,
	type FinisherDeps, type FinishTrigger, type PageText,
} from './waiting-finisher';

const TAB_LOAD_CAP_MS = 15_000;
// Hard cap on reading the opened page; the window is closed either way.
const EXTRACT_CAP_MS = 20_000;
// The fallback window id, kept in session storage so a worker that died
// mid-run closes the window on its next start.
const OPEN_WINDOW_KEY = 'finish:openWindowId';
const OPEN_TAB_KEY = 'finish:openTabId';
// The addresses the hidden tab showed, in local storage: a browser that quits or crashes
// mid-run can bring the tab back, with a new id.
const HIDDEN_PAGES_KEY = 'finish:hiddenPages';

const store = {
	async get(key: string) {
		const r = await browser.storage.local.get(key);
		return r[key];
	},
	async set(key: string, value: any) {
		await browser.storage.local.set({ [key]: value });
	},
};

const c = () => chrome as any;

// --- primary method: worker fetch with the browser's own cookies ----------
/** `withHtml` false: only what the answer says about the page, for a browser whose request carries no sign-in. */
export async function fetchPage(url: string, withHtml = true) {
	const res = await limitedFetch(url, { credentials: 'include', redirect: 'follow', headers: { Accept: 'text/html,application/xhtml+xml' } });
	const type = res.headers.get('content-type') || '';
	const isPage = /html|xml/i.test(type);
	const isFile = res.ok && ((!!type && !isPage) || /^\s*attachment/i.test(res.headers.get('content-disposition') || ''));
	let html = '';
	if (!withHtml) void res.body?.cancel().catch(() => {});
	else if (res.ok && isPage) {
		html = await res.text();
		if (html.length > MAX_HTML_BYTES) html = '';
	}
	return { status: res.status, html, finalUrl: res.url || url, isFile };
}

// --- fallback B: minimized window, graveyard order (plan choice 13) -------
const inFirefox = () => browser.runtime.getURL('').startsWith('moz-extension:');
/**
 * The blank page of the hidden tab is the clipper's own, not about:blank. Zen opens a tab
 * on an about: address in the container of the space in front, where the reader may not be
 * signed in. A tab that an extension opens on its own page gets no container.
 */
const blankPage = () => browser.runtime.getURL('blank.html');
// Firefox opens a tab as about:blank and calls that one complete before the real page
// starts to load. It gives no address for it: the clipper may only see those of websites and its own.
const stillBlank = (tab: { url?: string }) => inFirefox() && (!tab.url || tab.url === 'about:blank' || tab.url === blankPage());

export async function waitForComplete(tabId: number): Promise<void> {
	const tab = await browser.tabs.get(tabId);
	if (tab.status === 'complete' && !stillBlank(tab)) return;
	await nextPageLoaded(tabId);
}

/** Resolves when a page in the tab has loaded, or after 15 seconds. */
function nextPageLoaded(tabId: number): Promise<void> {
	return new Promise<void>((resolve) => {
		const done = () => { browser.tabs.onUpdated.removeListener(onUpdated); clearTimeout(timer); resolve(); };
		const onUpdated = (id: number, info: { status?: string }, updated: { url?: string }) => {
			if (id === tabId && info.status === 'complete' && !stillBlank(updated)) done();
		};
		const timer = setTimeout(done, TAB_LOAD_CAP_MS);
		browser.tabs.onUpdated.addListener(onUpdated);
	});
}

// The worker cannot message itself, so this is extractPageContent's job done
// directly: make sure the content script is in the tab, then ask it.
// `asMarkdown`: the page also gives its article as markdown.
async function extractFromTab(tabId: number, asMarkdown: boolean): Promise<any> {
	// A page without the script: Chrome and Firefox refuse the message, Safari gives no answer to it.
	const isThere = async () => !!(await browser.tabs.sendMessage(tabId, { action: 'ping' }).catch(() => null));
	if (!(await isThere())) {
		await browser.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
		for (let i = 0; i < 8 && !(await isThere()); i++) await new Promise((r) => setTimeout(r, 50));
	}
	return browser.tabs.sendMessage(tabId, { action: 'getPageContent', scrollToLoad: true, ...(asMarkdown ? { asMarkdown } : {}) });
}

const session = () => c().storage?.session;

type Tab = Awaited<ReturnType<typeof browser.tabs.get>>;

/** A page opened to be read. Whatever happens, the reader calls close. */
export interface OpenPage {
	tabId: number;
	loaded: () => Promise<void>;
	// False once the page is not ours to read any more. Someone took it over, and what it shows then is
	// theirs and may be another page. Or it went on to a site the reader does not allow.
	stillOurs?: () => Promise<boolean>;
	close: () => Promise<void>;
}

// What is open right now, in session storage: a background that stopped mid-run closes it on its next start.
export const remember = async (key: string, id: number) => { try { await session()?.set({ [key]: id }); } catch { /* best effort */ } };
export const forget = async (key: string) => { try { await session()?.remove(key); } catch { /* best effort */ } };

async function closeWindow(windowId: number): Promise<void> {
	await browser.windows.remove(windowId).catch(() => {});
	await forget(OPEN_WINDOW_KEY);
}

const tabIds = async (): Promise<Set<number | undefined>> => new Set((await browser.tabs.query({})).map((tab) => tab.id));

/**
 * Zen shows every tab in all its windows, so a page outlives the window it was opened in.
 * The window goes first: with our tab gone, it would take over the reader's tab and close
 * that. The copy is then known by being new since `before` and by showing the same page.
 */
async function closeWindowAndCopies(windowId: number, tabId: number, before: Set<number | undefined>): Promise<void> {
	let copies: Tab[] = [];
	let url: string | undefined;
	try {
		url = (await browser.tabs.get(tabId)).url;
		copies = (await browser.tabs.query({})).filter((tab) => !before.has(tab.id) && tab.windowId !== windowId);
	} catch { /* closed already */ }
	await closeWindow(windowId);
	for (let i = 0; url && copies.length && i < 10; i++) {
		for (const { id } of copies) {
			const tab = await browser.tabs.get(id!).catch(() => null);
			if (tab?.url === url) return void await browser.tabs.remove(id!).catch(() => {});
		}
		await new Promise((r) => setTimeout(r, 100));
	}
}

/** Closes the hidden tab, unless someone brought it into view: then it is theirs, with its sound. */
async function closeHiddenTab(tabId: number): Promise<void> {
	if (await isHidden(tabId)) {
		// Closed on about:blank, a tab does not come up under "reopen closed tab".
		await show(tabId, 'about:blank').catch(() => {});
		await waitUntil(tabId, (tab) => !tab.url || tab.url === 'about:blank');
		if (await isHidden(tabId)) await browser.tabs.remove(tabId).catch(() => {});
	} else {
		await browser.tabs.update(tabId, { muted: false }).catch(() => {});
	}
	await forget(OPEN_TAB_KEY);
}

const isHidden = async (tabId: number): Promise<boolean> => {
	try { return !!(await browser.tabs.get(tabId)).hidden; } catch { return false; }
};

/**
 * Tells which tabs the clipper has open to read a waiting save. They close within seconds,
 * so nothing else may use them.
 */
export async function openedToRead(): Promise<(tab: Tab) => boolean> {
	let windowId: unknown;
	try { windowId = (await session()?.get(OPEN_WINDOW_KEY))?.[OPEN_WINDOW_KEY]; } catch { /* none is known */ }
	return (tab) => tab.id === runTab || (windowId !== undefined && tab.windowId === windowId);
}

// One at a time, and done before a run opens a tab of its own.
let sweeping: Promise<void> = Promise.resolve();
const closeLeftovers = (atStart: boolean): Promise<void> => (sweeping = sweeping.then(() => sweep(atStart)));

/** Closes a page left open by a background that stopped mid-run, or by a browser that did. */
async function sweep(atStart: boolean): Promise<void> {
	for (const [key, close] of [[OPEN_WINDOW_KEY, closeWindow], [OPEN_TAB_KEY, closeHiddenTab]] as const) {
		try {
			const id = (await session()?.get(key))?.[key];
			if (typeof id === 'number') await close(id);
		} catch { /* nothing to close */ }
	}
	try {
		const pages = await hiddenPages();
		if (!pages.length) return;
		// Firefox brings the tab back hidden, Zen in full view. The address alone could be a tab
		// of the reader's own; the browser also remembers that the clipper muted this one.
		const left = (await browser.tabs.query({})).filter((tab) => pages.includes(tab.url ?? '') && tab.mutedInfo?.extensionId === browser.runtime.id);
		for (const tab of left) await browser.tabs.remove(tab.id!).catch(() => {});
		// Right at the start the browser may not have brought its tabs back yet: the next run looks once more.
		if (left.length || !atStart) await browser.storage.local.remove(HIDDEN_PAGES_KEY);
	} catch { /* no hidden tabs in this browser */ }
}

const hiddenPages = async () => ((await store.get(HIDDEN_PAGES_KEY)) as string[] | undefined) ?? [];
const rememberPage = async (url: string) => {
	const pages = await hiddenPages();
	if (!pages.includes(url)) await store.set(HIDDEN_PAGES_KEY, [...pages, url]);
};

/**
 * The window a page can be read in with the reader's own sign-ins, so not a private one.
 * Left to itself, Firefox opens a tab in the window in front, private or not.
 */
export async function normalWindow(): Promise<number | null> {
	const open = (await browser.windows.getAll({ windowTypes: ['normal'] })).filter((w) => !w.incognito);
	return (open.find((w) => w.focused) ?? open[0])?.id ?? null;
}

/**
 * Firefox only, where tabs.hide exists once the permission is held: a blank tab that is
 * taken out of the tab bar at once. A window is no way to go unnoticed there: Firefox
 * opens it in front, even a minimized one, and it takes the keyboard for a moment.
 * Null when the browser would not hide the tab.
 */
async function newHiddenTab(windowId: number): Promise<number | null> {
	let tabId: number | undefined;
	try {
		await rememberPage(blankPage());
		tabId = (await browser.tabs.create({ url: blankPage(), windowId, active: false, muted: true })).id;
		if (tabId === undefined) return null;
		await remember(OPEN_TAB_KEY, tabId);
		if ((await browser.tabs.hide(tabId)).includes(tabId)) return tabId;
	} catch { /* the window closed, or the permission was taken back */ }
	if (tabId !== undefined) await browser.tabs.remove(tabId).catch(() => {});
	await forget(OPEN_TAB_KEY);
	return null;
}

// One hidden tab serves every page of a run: Zen shows a notice each time a tab is hidden,
// and what is being typed at that moment is lost.
let runTab: number | null = null;

/** Closes the run's hidden tab, if it had one. Every run ends with this. */
export async function closeRunTab(): Promise<void> {
	if (runTab === null) return;
	const tabId = runTab;
	runTab = null;
	await closeHiddenTab(tabId);
	await browser.storage.local.remove(HIDDEN_PAGES_KEY);
}

// loadReplace keeps the pages out of the tab's own history, so "reopen closed tab" has nothing to bring back.
const show = (tabId: number, url: string) => browser.tabs.update(tabId, { url, loadReplace: true });

/** Whether the hidden tab gets there within a second. No when it is closed or brought into view. */
async function waitUntil(tabId: number, there: (tab: Tab) => boolean): Promise<boolean> {
	try {
		for (let i = 0; i < 10; i++) {
			const tab = await browser.tabs.get(tabId);
			if (!tab.hidden) return false;
			if (there(tab)) return true;
			await new Promise((r) => setTimeout(r, 100));
		}
	} catch { /* someone closed it */ }
	return false;
}

const readyForNextPage = (tabId: number) => waitUntil(tabId, (tab) => stillBlank(tab) && tab.status === 'complete');

/** The page in the run's hidden tab. Null when there is none to be had. */
async function openHiddenTab(url: string, windowId: number): Promise<OpenPage | null> {
	if (typeof browser.tabs.hide !== 'function') return null;
	if (runTab !== null && !(await readyForNextPage(runTab))) await closeRunTab();
	runTab ??= await newHiddenTab(windowId);
	if (runTab === null) return null;
	const tabId = runTab;
	// Listening starts before the page does. Asking afterwards is no use: Firefox can call
	// the tab complete while the page is still coming in.
	const loading = nextPageLoaded(tabId);
	try {
		await rememberPage(url);
		await show(tabId, url);
	} catch {
		await closeRunTab();
		return null;
	}
	return {
		tabId,
		loaded: async () => {
			await loading;
			// The site may have sent it on to another address.
			const { url: landed } = await browser.tabs.get(tabId);
			if (landed) await rememberPage(landed);
		},
		stillOurs: () => isHidden(tabId),
		// Blank again after each page, so one article can never be read as the next one.
		close: async () => { if (await isHidden(tabId)) await show(tabId, blankPage()).catch(() => {}); },
	};
}

/**
 * A window that is minimized as soon as it can be. Firefox ignores focused: false, so
 * there it is created minimized; elsewhere it opens unfocused and is then minimized.
 */
async function openMinimizedWindow(url: string): Promise<OpenPage | null> {
	const before = inFirefox() ? await tabIds() : null;
	const win = await browser.windows.create(inFirefox() ? { url, state: 'minimized', incognito: false } : { url, focused: false, state: 'normal' });
	const windowId = win.id;
	if (windowId === undefined) return null;
	try {
		await remember(OPEN_WINDOW_KEY, windowId);
		// Straight away, so it spends as little time on screen as possible.
		await browser.windows.update(windowId, { state: 'minimized' });
		// The new window of Zen comes with the reader's own tabs in it. Ours is the one in front.
		const tabId = (inFirefox() ? win.tabs?.find((tab) => tab.active) : win.tabs?.[0])?.id;
		if (tabId !== undefined) return { tabId, loaded: () => waitForComplete(tabId), close: () => before ? closeWindowAndCopies(windowId, tabId, before) : closeWindow(windowId) };
	} catch (e) {
		await closeWindow(windowId);
		throw e;
	}
	await closeWindow(windowId);
	return null;
}

/** `pressed`: someone asked for this run, so a window may open where there is none. */
async function openOutOfSight(url: string, pressed: boolean): Promise<OpenPage | null> {
	if (!inFirefox()) return openMinimizedWindow(url);
	const windowId = await normalWindow();
	if (windowId === null && !pressed) throw new ReadGivenUp('No window to read in');
	return (windowId === null ? null : await openHiddenTab(url, windowId)) ?? openMinimizedWindow(url);
}

/** Runs one read of the page, and gives it up when the page is not ours any more by then. */
async function reading<T>(page: OpenPage, read: () => Promise<T>): Promise<T> {
	const giveUpIfNotOurs = async () => { if (page.stillOurs && !(await page.stillOurs())) throw new ReadGivenUp('The page is not ours to read any more'); };
	try {
		const result = await read().catch(async (e) => { await giveUpIfNotOurs(); throw e; });
		await giveUpIfNotOurs();
		return result;
	} finally {
		await page.close();
	}
}

async function openForExtraction(url: string, pressed: boolean): Promise<PageText | null> {
	const opened = await openOutOfSight(url, pressed);
	return opened && readArticle(opened, 'in the background');
}

/** The article of an opened page, which is closed afterwards. `markdown`: where its HTML is turned into text. */
export function readArticle(opened: OpenPage, markdown: 'in the page' | 'in the background'): Promise<PageText | null> {
	const { tabId } = opened;
	const inPage = markdown === 'in the page';
	return reading(opened, async () => {
		await opened.loaded();
		// The page may have redirected somewhere we must not read.
		const tab = await browser.tabs.get(tabId);
		if (!isSafeFetchUrl(tab.url || '')) return null;
		await new Promise((r) => setTimeout(r, 1000));
		const page = await withTimeout(extractFromTab(tabId, inPage), EXTRACT_CAP_MS, 'Page extraction');
		if (!page || !page.content) return null;
		// A page can move itself on after the check above. So the text comes with the address it was read at.
		const readAt = String(page.pageUrl || '');
		if (!isSafeFetchUrl(readAt)) return null;
		const text = inPage ? String(page.markdown || '') : await contentToMarkdown(page.content, readAt);
		return { text, title: tab.title || '', pageHtml: String(page.pageHtml || '') };
	});
}

// READ-414: a followed site's feed in a minimized window, for a site that shows a
// bot check to a plain fetch. Polls the tab every second until its title is no longer
// the check page (30 s at most), then reads the raw text; no Defuddle on a feed.
function snapshotTab(): FeedTabSnapshot {
	const doc = document;
	const src = doc.getElementById('webkit-xml-viewer-source-xml');
	const ser = new XMLSerializer();
	const kids = doc.body?.children;
	return {
		contentType: doc.contentType || '',
		xmlSource: src ? Array.from(src.childNodes).map((n) => ser.serializeToString(n)).join('') : '',
		outerHTML: doc.documentElement?.outerHTML || '',
		bodyText: doc.body?.innerText || doc.documentElement?.textContent || '',
		preOnly: !!kids && kids.length === 1 && kids[0].tagName === 'PRE',
	};
}

async function readFeedInWindow(url: string, pressed: boolean): Promise<string | null> {
	const opened = await openOutOfSight(url, pressed);
	if (!opened) return null;
	const { tabId } = opened;
	return reading(opened, async () => {
		if (inFirefox()) await opened.loaded();
		const deadline = Date.now() + FEED_WINDOW_CAP_MS;
		while (Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 1000));
			const tab = await browser.tabs.get(tabId);
			if (stillBlank(tab)) continue;
			// The check may have sent the tab somewhere we must not read.
			if (!isSafeFetchUrl(tab.url || '')) return null;
			if (tab.status !== 'complete' || isCheckPageTitle(tab.title)) continue;
			const [res] = await browser.scripting.executeScript({ target: { tabId }, func: snapshotTab });
			const snap = res?.result as FeedTabSnapshot | undefined;
			return snap ? pickFeedText(snap) : null;
		}
		return null;
	});
}

const API_CALLS = ['list', 'provideText', 'markUnreadable', 'provideFeedText'] as const;
const WAITS = ['fetchPage', 'readTranscript', 'extractHtml', 'openForExtraction', 'readFeedInWindow', 'sleep'] as const;

/** The same tools, where everything a run waits for fails once `stop` is aborted. */
export const stopWith = (deps: FinisherDeps, stop: AbortSignal): FinisherDeps =>
	stoppable({ ...deps, api: stoppable(deps.api, API_CALLS, stop) }, WAITS, stop);

/** `stop` is aborted when the run has used up its time. */
export async function makeDeps(pressed: boolean, stop: AbortSignal): Promise<FinisherDeps> {
	const settings = await loadReadingSettings();
	return stopWith({
		store,
		stop,
		api: createWaitingApi(settings.captureUrl, settings.token, limitedFetchText),
		hasToken: async () => !!(await loadReadingSettings()).token,
		// Optional all-sites grant (store build). A missing grant skips the run quietly.
		hasAccess: async () => {
			try { return await browser.permissions.contains({ origins: FINISH_ORIGINS }); } catch { return false; }
		},
		fetchPage,
		// READ-38: transcripts for waiting YouTube items, read in the worker with credentials omit.
		readTranscript: (videoId) => readYouTubeTranscript(limitedFetchText, videoId),
		extractHtml,
		hasWindow: async () => !inFirefox() || (await normalWindow()) !== null,
		openForExtraction: (url) => openForExtraction(url, pressed),
		// READ-414: a followed site's feed behind a bot check.
		readFeedInWindow: (url) => readFeedInWindow(url, pressed),
		syncGoing,
		sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
		now: () => Date.now(),
	}, stop);
}

// One run at a time finishes saves. The 5 minute check runs beside a sync, whose own finish
// step or a press can come while the check is at it: those wait for it and then run. The check
// itself has nothing to add to a run that is going, and the next one is 5 minutes away.
let inFlight: ReturnType<typeof runFinisher> | null = null;
/** Settles when no run is finishing saves. A sync waits here first, so that the wait is not taken off its own time. */
export async function finishFree(): Promise<void> {
	while (inFlight) await inFlight.catch(() => {});
}
export async function runFinish(trigger: FinishTrigger, stop: AbortSignal, tools = makeDeps) {
	while (inFlight && trigger !== 'poll') await inFlight.catch(() => {});
	if (inFlight) return nothingDone('busy');
	inFlight = (async () => {
		try {
			if (inFirefox()) await closeLeftovers(false);
			return await runFinisher(await tools(trigger === 'now', stop), trigger);
		} finally {
			await closeRunTab();
			await releaseHtmlReader();
		}
	})();
	try {
		return await inFlight;
	} finally {
		inFlight = null;
	}
}

// Only the clipper's own pages and its lazyreader.app relay may ask for a run.
export function trustedSender(sender: any): boolean {
	if (!sender || sender.id !== browser.runtime.id) return false;
	if (!sender.tab || ownPageSender(sender)) return true;
	try {
		return new URL(sender.url || sender.tab.url || '').origin === 'https://lazyreader.app';
	} catch {
		return false;
	}
}

/** The clipper's own pages only (settings runs in a tab, so sender.tab alone says nothing). */
export function ownPageSender(sender: any): boolean {
	return isOwnPageSender(sender, browser.runtime.id, browser.runtime.getURL(''));
}

// The triggers (alarm, startup, idle, Finish now) moved to sync-runner.ts with
// choice 26: one schedule for the whole clipper. Only the on/off switch stays here.
export function initWaitingRunner(): void {
	if (!finishSupported()) return;
	void closeLeftovers(true);
	browser.runtime.onMessage.addListener((request: unknown, sender: unknown, sendResponse: (r?: any) => void): true | undefined => {
		const req = request as { action?: string; enabled?: boolean };
		if (!req || typeof req !== 'object' || req.action !== 'finishSetEnabled') return undefined;
		if (!ownPageSender(sender)) return undefined;
		void (async () => {
			const state = await loadFinishState(store);
			state.enabled = !!req.enabled;
			await saveFinishState(store, state);
			sendResponse({ ok: true });
		})();
		return true;
	});
}
