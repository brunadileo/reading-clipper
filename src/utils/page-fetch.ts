// READ-581: send one request from inside a page of the site itself. Threads
// answers its paging call only when it comes from a threads.com page: the same
// call from the extension's worker gets a 200 that is not data. Background
// worker only. The request runs in a tab of that site (one the user has open,
// or a background tab opened for the run and closed after it), with the page's
// own cookies; nothing of the page is read and no cookie value passes through here.
import browser from './browser-polyfill';
import { normalWindow, openedToRead, waitForComplete } from './waiting-runner';
import { withTimeout } from './with-timeout';

export interface PageFetchInit {
	method: string;
	headers: Record<string, string>;
	body: string;
}

export interface PageFetchResult {
	status: number;
	text: string;
}

const CALL_CAP_MS = 30_000;
// How long pageRead waits for the element to appear, and how often it asks.
const READ_WAIT_MS = 20_000;
const READ_POLL_MS = 500;
const c = () => chrome as any;

// The tab used by the current run. `own` is true when this file opened it.
let held: { tabId: number; origin: string; own: boolean } | null = null;

const originOf = (raw: string): string | null => {
	try { return new URL(raw).origin; } catch { return null; }
};

async function tabFor(pageUrl: string, origin: string): Promise<number> {
	if (held && held.origin === origin) {
		// The user may have moved the tab elsewhere since the last call.
		const tab = await browser.tabs.get(held.tabId).catch(() => null);
		if (tab && originOf(tab.url ?? '') === origin) return held.tabId;
		await closePageFetchTab();
	}
	const open = await browser.tabs.query({ url: `${origin}/*` }).catch(() => []);
	// Not one of a private window: the reader is signed in there as nobody, or as someone else.
	// Nor one the 5 minute check is reading a save in, which closes under the request.
	const beingRead = await openedToRead();
	const ready = open.find((t) => typeof t.id === 'number' && !t.incognito && !beingRead(t) && t.status === 'complete' && !t.discarded);
	if (ready?.id !== undefined) {
		held = { tabId: ready.id, origin, own: false };
		return ready.id;
	}
	// Named, because the browser has no window of its own choice when none was in front lately.
	const windowId = await normalWindow();
	if (windowId === null) throw new Error('No browser window is open to read in. The next sync tries again');
	const made = await browser.tabs.create({ url: pageUrl, active: false, windowId });
	if (typeof made.id !== 'number') throw new Error('Could not open a tab for the request');
	held = { tabId: made.id, origin, own: true };
	await waitForComplete(made.id);
	return made.id;
}

/** One request to `url`, sent from a page of the same site. `url` must be on the origin of `pageUrl`. */
export async function pageFetch(pageUrl: string, url: string, init: PageFetchInit): Promise<PageFetchResult> {
	const origin = originOf(pageUrl);
	if (!origin || !origin.startsWith('https://') || originOf(url) !== origin) throw new Error('Page request to another site refused');
	const tabId = await tabFor(pageUrl, origin);
	const run = c().scripting.executeScript({
		target: { tabId },
		world: 'MAIN',
		args: [url, init],
		// No async/await in here: this function is copied into the page as text, and the
		// es6 build turns async into a call to a helper that does not exist in the page.
		func: (u: string, i: PageFetchInit) =>
			// An empty body is left out: fetch refuses a GET that carries one.
			fetch(u, { method: i.method, headers: i.headers, body: i.body || undefined, credentials: 'include' })
				.then((res) => res.text().then((text) => ({ status: res.status, text })))
				.catch((e) => ({ status: 0, text: String(e) })),
	});
	const out: any = await withTimeout(run, CALL_CAP_MS, 'The request in the page');
	const result = out?.[0]?.result;
	if (!result || typeof result.status !== 'number') throw new Error('The page did not answer the request');
	return { status: result.status, text: String(result.text ?? '') };
}

/**
 * The text of one element of a loaded page of the site, by its id; null when the page has no
 * such element. TikTok answers a fetch of its home page (from the worker and from a page alike)
 * with a short placeholder, so the signed-in account can only be read from a page it has rendered.
 * Same tab rule as pageFetch.
 */
export async function pageRead(pageUrl: string, elementId: string): Promise<string | null> {
	const origin = originOf(pageUrl);
	if (!origin || !origin.startsWith('https://')) throw new Error('Page read on another site refused');
	const tabId = await tabFor(pageUrl, origin);
	// A fresh TikTok tab first shows a placeholder and then loads the real page, so "complete"
	// comes before the element exists (seen live 2026-12-10). Ask again until it is there.
	const until = Date.now() + READ_WAIT_MS;
	for (;;) {
		const run = c().scripting.executeScript({
			target: { tabId },
			args: [elementId],
			// Plain function, no async: see pageFetch.
			func: (id: string) => {
				const el = document.getElementById(id);
				return { text: el ? el.textContent : null };
			},
		});
		// A tab in the middle of a navigation refuses the script: that is a "not yet" too.
		const out: any = await withTimeout(run, CALL_CAP_MS, 'Reading the page').catch(() => null);
		const text = out?.[0]?.result?.text;
		if (typeof text === 'string' && text.trim()) return text;
		if (Date.now() >= until) return null;
		await new Promise((r) => setTimeout(r, READ_POLL_MS));
	}
}

/** End of a run: close the tab if this file opened it. The user's own tab is left alone. */
export async function closePageFetchTab(): Promise<void> {
	const h = held;
	held = null;
	if (h?.own) await browser.tabs.remove(h.tabId).catch(() => {});
}
