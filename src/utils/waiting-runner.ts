// READ-181: browser wiring for the waiting-article finisher. Runs in the
// background worker only. Rules are in waiting-finisher.ts.
import browser from './browser-polyfill';
import { loadReadingSettings } from './storage-utils';
import { createWaitingApi } from './waiting-api';
import { isSafeFetchUrl } from './full-text-check';
import { FEED_WINDOW_CAP_MS, isCheckPageTitle, pickFeedText, type FeedTabSnapshot } from './feed-read';
import { isOwnPageSender } from './sync-schedule';
import { readYouTubeTranscript } from './youtube-transcript';
import { finishSupported } from './finish-support';
import { contentToMarkdown, extractHtml, releaseHtmlReader } from './html-reader';
import { withTimeout } from './with-timeout';
import {
	FINISH_ORIGINS, loadFinishState, runFinisher, saveFinishState, MAX_HTML_BYTES,
	type FinisherDeps, type FinishTrigger, type PageText,
} from './waiting-finisher';

const TAB_LOAD_CAP_MS = 15_000;
// Hard cap on reading the opened page; the window is closed either way.
const EXTRACT_CAP_MS = 20_000;
// The fallback window id, kept in session storage so a worker that died
// mid-run closes the window on its next start.
const OPEN_WINDOW_KEY = 'finish:openWindowId';
const OPEN_TAB_KEY = 'finish:openTabId';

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
export async function fetchPage(url: string) {
	const res = await fetch(url, { credentials: 'include', redirect: 'follow', headers: { Accept: 'text/html,application/xhtml+xml' } });
	const type = res.headers.get('content-type') || '';
	let html = '';
	if (res.ok && /html|xml/i.test(type)) {
		html = await res.text();
		if (html.length > MAX_HTML_BYTES) html = '';
	}
	return { status: res.status, html, finalUrl: res.url || url };
}

// --- fallback B: minimized window, graveyard order (plan choice 13) -------
const BLANK = 'about:blank';
const inFirefox = () => browser.runtime.getURL('').startsWith('moz-extension:');
// Firefox opens a tab as a blank page and calls that one complete before the real page
// starts to load. It gives no address for it: the clipper may only see those of websites.
const stillBlank = (tab: { url?: string }) => inFirefox() && (!tab.url || tab.url === BLANK);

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
async function extractFromTab(tabId: number): Promise<any> {
	try {
		await browser.tabs.sendMessage(tabId, { action: 'ping' });
	} catch {
		await browser.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
		for (let i = 0; i < 8; i++) {
			try { await browser.tabs.sendMessage(tabId, { action: 'ping' }); break; } catch { await new Promise((r) => setTimeout(r, 50)); }
		}
	}
	return browser.tabs.sendMessage(tabId, { action: 'getPageContent', scrollToLoad: true });
}

const session = () => c().storage?.session;

/** A page opened to be read. Whatever happens, the reader calls close. */
interface OpenPage {
	tabId: number;
	loaded: () => Promise<void>;
	close: () => Promise<void>;
}

// What is open right now, in session storage: a background that stopped mid-run closes it on its next start.
const remember = async (key: string, id: number) => { try { await session()?.set({ [key]: id }); } catch { /* best effort */ } };
const forget = async (key: string) => { try { await session()?.remove(key); } catch { /* best effort */ } };

async function closeWindow(windowId: number): Promise<void> {
	await browser.windows.remove(windowId).catch(() => {});
	await forget(OPEN_WINDOW_KEY);
}

async function closeTab(tabId: number): Promise<void> {
	await browser.tabs.remove(tabId).catch(() => {});
	await forget(OPEN_TAB_KEY);
}

/** A page left open by a background that stopped mid-run. */
async function closeLeftovers(): Promise<void> {
	for (const [key, close] of [[OPEN_WINDOW_KEY, closeWindow], [OPEN_TAB_KEY, closeTab]] as const) {
		try {
			const id = (await session()?.get(key))?.[key];
			if (typeof id === 'number') await close(id);
		} catch { /* nothing to close */ }
	}
}

/**
 * Firefox only, where tabs.hide exists once the permission is held: a blank tab that is
 * taken out of the tab bar at once. A window is no way to go unnoticed there: Firefox
 * opens it in front, even a minimized one, and it takes the keyboard for a moment.
 * Null when the browser would not hide the tab.
 */
async function newHiddenTab(): Promise<number | null> {
	if (typeof browser.tabs.hide !== 'function') return null;
	let tabId: number | undefined;
	try {
		tabId = (await browser.tabs.create({ url: BLANK, active: false, muted: true })).id;
		if (tabId === undefined) return null;
		await remember(OPEN_TAB_KEY, tabId);
		if ((await browser.tabs.hide(tabId)).includes(tabId)) return tabId;
	} catch { /* no window to put a tab in, or the permission was taken back */ }
	if (tabId !== undefined) await closeTab(tabId);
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
	await closeTab(tabId);
}

// loadReplace keeps the pages out of the tab's own history, so "reopen closed tab" has nothing to bring back.
const show = (tabId: number, url: string) => browser.tabs.update(tabId, { url, loadReplace: true });

/** Whether the tab is still hidden and back on its blank page. Waits a second for a slow one. */
async function readyForNextPage(tabId: number): Promise<boolean> {
	try {
		for (let i = 0; i < 10; i++) {
			const tab = await browser.tabs.get(tabId);
			if (!tab.hidden) return false;
			if (stillBlank(tab) && tab.status === 'complete') return true;
			await new Promise((r) => setTimeout(r, 100));
		}
	} catch { /* someone closed it */ }
	return false;
}

/** The page in the run's hidden tab. Null when there is none to be had. */
async function openHiddenTab(url: string): Promise<OpenPage | null> {
	if (runTab !== null && !(await readyForNextPage(runTab))) await closeRunTab();
	runTab ??= await newHiddenTab();
	if (runTab === null) return null;
	const tabId = runTab;
	// Listening starts before the page does. Asking afterwards is no use: Firefox can call
	// the tab complete while the page is still coming in.
	const loading = nextPageLoaded(tabId);
	try {
		await show(tabId, url);
	} catch {
		await closeRunTab();
		return null;
	}
	// Blank again after each page, so one article can never be read as the next one.
	return { tabId, loaded: () => loading, close: async () => { await show(tabId, BLANK).catch(() => {}); } };
}

/**
 * A window that is minimized as soon as it can be. Firefox ignores focused: false, so
 * there it is created minimized; elsewhere it opens unfocused and is then minimized.
 */
async function openMinimizedWindow(url: string): Promise<OpenPage | null> {
	const win = await browser.windows.create(inFirefox() ? { url, state: 'minimized' } : { url, focused: false, state: 'normal' });
	const windowId = win.id;
	if (windowId === undefined) return null;
	try {
		await remember(OPEN_WINDOW_KEY, windowId);
		// Straight away, so it spends as little time on screen as possible.
		await browser.windows.update(windowId, { state: 'minimized' });
		const tabId = win.tabs?.[0]?.id;
		if (tabId !== undefined) return { tabId, loaded: () => waitForComplete(tabId), close: () => closeWindow(windowId) };
	} catch (e) {
		await closeWindow(windowId);
		throw e;
	}
	await closeWindow(windowId);
	return null;
}

const openOutOfSight = async (url: string): Promise<OpenPage | null> => (await openHiddenTab(url)) ?? openMinimizedWindow(url);

async function openForExtraction(url: string): Promise<PageText | null> {
	const opened = await openOutOfSight(url);
	if (!opened) return null;
	const { tabId } = opened;
	try {
		await opened.loaded();
		// The page may have redirected somewhere we must not read.
		const tab = await browser.tabs.get(tabId);
		if (!isSafeFetchUrl(tab.url || '')) return null;
		await new Promise((r) => setTimeout(r, 1000));
		const page = await withTimeout(extractFromTab(tabId), EXTRACT_CAP_MS, 'Page extraction');
		if (!page || !page.content) return null;
		const text = await contentToMarkdown(page.content, tab.url || url);
		return { text, title: tab.title || '', pageHtml: String(page.pageHtml || '') };
	} finally {
		await opened.close();
	}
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

export async function readFeedInWindow(url: string): Promise<string | null> {
	const opened = await openOutOfSight(url);
	if (!opened) return null;
	const { tabId } = opened;
	try {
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
	} finally {
		await opened.close();
	}
}

export async function makeDeps(): Promise<FinisherDeps> {
	const settings = await loadReadingSettings();
	return {
		store,
		api: createWaitingApi(settings.captureUrl, settings.token),
		hasToken: async () => !!(await loadReadingSettings()).token,
		// Optional all-sites grant (store build). A missing grant skips the run quietly.
		hasAccess: async () => {
			try { return await browser.permissions.contains({ origins: FINISH_ORIGINS }); } catch { return false; }
		},
		fetchPage,
		// READ-38: transcripts for waiting YouTube items, read in the worker with credentials omit.
		readTranscript: (videoId) => readYouTubeTranscript(fetch, videoId),
		extractHtml,
		openForExtraction,
		// READ-414: a followed site's feed behind a bot check.
		readFeedInWindow,
		sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
		now: () => Date.now(),
	};
}

// One run at a time in this worker: the stored running flag alone lets two
// triggers that arrive together both start (each reads it before either saves).
let inFlight: ReturnType<typeof runFinisher> | null = null;
export async function runFinish(trigger: FinishTrigger) {
	if (inFlight) return { skipped: 'busy' as const, finished: 0, membersOnly: 0, unreadable: 0, retryLater: 0, transcriptsBlocked: false, stopped: null };
	inFlight = (async () => {
		try {
			return await runFinisher(await makeDeps(), trigger);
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
	void closeLeftovers();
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
