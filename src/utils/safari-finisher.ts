// Finishing waiting saves in Safari on the Mac. Background only. The rules of a run are
// those of the other browsers (waiting-finisher.ts). What differs is here:
// - The app talks to Lazy Reader, with its own sign-in (safari-app.ts).
// - A page is read in a tab behind the open one. Safari cannot hide a tab, and it brings
//   every new window to the front.
// - A request from the background carries no sign-in, so what it brings is never the text.
//   It only tells that a page is better not opened: gone, a file, or on a place that must not be
//   read. Signed in, the same page may be fine, so that is never held against the save.
// - There is no settings page, and no sync whose schedule this could be a part of.
import browser from './browser-polyfill';
import { finishSupported } from './finish-support';
import { isSafeFetchUrl } from './full-text-check';
import { runLimited } from './job-limit';
import { REQUEST_LIMIT_MS } from './limited-fetch';
import { startBeating } from './run-alive';
import { appConnected, askThroughApp, type NativeSend } from './safari-app';
import { SAFARI_STARTS_ON, SAFARI_TABS_PER_CHECK, TOLD_KEY } from './safari-finish-options';
import { waitingApi } from './waiting-api';
import { FINISH_ORIGINS, isEnabled, loadFinishState, nothingDone, ReadGivenUp, saveFinishState, type FetchedPage, type FinisherDeps, type FinishResult, type FinishTrigger, type PageText } from './waiting-finisher';
import { fetchPage, forget, normalWindow, ownPageSender, readArticle, remember, runFinish, stopWith, trustedSender, type OpenPage } from './waiting-runner';
import { withTimeout } from './with-timeout';

export const CHECK_ALARM = 'waiting-saves-check';
export const CHECK_MINUTES = 5;
// A little less than the alarm's 5 minutes, so that an alarm is never the one that came too early.
const CHECK_GAP_MS = 4 * 60_000;
const CHECKED_KEY = 'finish:checkStartedAt';
// The tab a page is read in, in session storage: a background that stopped in the middle closes it on its next start.
const TAB_KEY = 'finish:openTabId';
const TAB_LOAD_CAP_MS = 15_000;
const LOOK_EVERY_MS = 250;
// How long a background that just started waits to hear which tab was clicked. That click may be what started it.
const HEAR_CLICKS_MS = 500;

const store = {
	get: async (key: string) => (await browser.storage.local.get(key))[key],
	set: (key: string, value: unknown) => browser.storage.local.set({ [key]: value }),
};

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Safari ignores the application id and always asks the app the extension came with.
const sendToApp: NativeSend = (message) =>
	withTimeout(browser.runtime.sendNativeMessage('application.id', message), REQUEST_LIMIT_MS, 'The Lazy Reader app');

async function mayRead(origins: string[]): Promise<boolean> {
	try { return await browser.permissions.contains({ origins }); } catch { return false; }
}

/** Whether Safari lets the clipper read this page. It can allow all sites but one, and then tells no address for that one. */
async function mayReadPage(url: string | undefined): Promise<boolean> {
	if (!url) return false;
	const { protocol, hostname } = new URL(url);
	return mayRead([`${protocol}//${hostname}/*`]);
}

const told = async () => typeof (await store.get(TOLD_KEY)) === 'number';

/** Whether tabs may open: every website is allowed, and the popup has said what will happen. */
const ready = async () => (await mayRead(FINISH_ORIGINS)) && (await told());

/** The page in a new tab behind the open one, without sound. */
async function openTabBehind(url: string): Promise<OpenPage | null> {
	const windowId = await normalWindow();
	if (windowId === null) throw new ReadGivenUp('No window to read in');
	const tabId = (await browser.tabs.create({ url, windowId, active: false, muted: true })).id;
	if (tabId === undefined) return null;
	// From the moment someone looks at the tab it is theirs, also when they have moved on since.
	let taken = false;
	const onActivated = (now: { tabId: number }) => {
		if (now.tabId !== tabId) return;
		taken = true;
		void forget(TAB_KEY);
		void browser.tabs.update(tabId, { muted: false }).catch(() => {});
	};
	browser.tabs.onActivated.addListener(onActivated);
	await remember(TAB_KEY, tabId);
	return {
		tabId,
		// Looks at the tab instead of waiting for an event, which could come before anyone listens.
		loaded: async () => {
			const until = Date.now() + TAB_LOAD_CAP_MS;
			while (!taken && Date.now() < until) {
				const tab = await browser.tabs.get(tabId);
				if (tab.active) return onActivated({ tabId });
				if (tab.status === 'complete' && /^https?:/.test(tab.url ?? '')) return;
				await pause(LOOK_EVERY_MS);
			}
		},
		// A tab that was closed is no longer ours either.
		stillOurs: async () => {
			const tab = await browser.tabs.get(tabId).catch(() => null);
			return !!tab && await mayReadPage(tab.url) && !taken;
		},
		close: async () => {
			browser.tabs.onActivated.removeListener(onActivated);
			// Once more: it may have been clicked before its id was written down.
			if (taken) return forget(TAB_KEY);
			await browser.tabs.remove(tabId).catch(() => {});
			await forget(TAB_KEY);
		},
	};
}

const leftTab = async (): Promise<unknown> => (await (chrome as any).storage?.session?.get(TAB_KEY))?.[TAB_KEY];

/** Someone looked at a tab. If it is the one a page was read in, it is theirs from now on, also after this background stopped. */
async function letGo(tabId: number): Promise<void> {
	if ((await leftTab()) !== tabId) return;
	await forget(TAB_KEY);
	await browser.tabs.update(tabId, { muted: false }).catch(() => {});
}

/** Closes a tab that a background left open when it stopped in the middle, unless someone looked at it since. */
async function closeLeftTab(): Promise<void> {
	try {
		if (typeof (await leftTab()) !== 'number') return;
		await pause(HEAR_CLICKS_MS);
		const tabId = await leftTab();
		if (typeof tabId !== 'number') return;
		if (!(await browser.tabs.get(tabId)).active) await browser.tabs.remove(tabId);
	} catch { /* closed already */ }
	await forget(TAB_KEY);
}
let leftTabClosed: Promise<void> = Promise.resolve();

async function readInTab(url: string): Promise<PageText | null> {
	// Safari lets a reader refuse one site. That says nothing about the save, so it is not a failed try.
	if (!(await mayReadPage(url))) throw new ReadGivenUp('This site is not allowed');
	const opened = await openTabBehind(url);
	// The background has no DOM here, so the page turns its own article into text.
	return opened && readArticle(opened, 'in the page');
}

/** What a request without a sign-in tells about the page. It may be wrong for someone who is signed in, so it costs no try. */
async function lookAt(url: string): Promise<FetchedPage> {
	const page = await fetchPage(url, false);
	if (page.status === 404 || page.status === 410) throw new ReadGivenUp('Not there without a sign-in');
	if (page.isFile) throw new ReadGivenUp('A file without a sign-in');
	if (!isSafeFetchUrl(page.finalUrl)) throw new ReadGivenUp('Leads to a place that must not be read');
	return { ...page, html: '' };
}

export async function safariDeps(_pressed: boolean, stop: AbortSignal): Promise<FinisherDeps> {
	await leftTabClosed;
	return stopWith({
		store,
		stop,
		api: waitingApi(askThroughApp(sendToApp)),
		codes: ['needs_text'],
		autoLimit: SAFARI_TABS_PER_CHECK,
		hasToken: () => appConnected(sendToApp).catch(() => false),
		hasAccess: () => mayRead(FINISH_ORIGINS),
		hasWindow: async () => (await normalWindow()) !== null,
		fetchPage: lookAt,
		extractHtml: async () => ({ text: '', title: '' }),
		openForExtraction: readInTab,
		sleep: pause,
		now: () => Date.now(),
	}, stop);
}

async function run(trigger: FinishTrigger) {
	const stopBeating = await startBeating();
	try {
		return await runLimited((stop) => runFinish(trigger, stop, safariDeps));
	} finally {
		stopBeating();
	}
}

let pressed = false;
/**
 * A press on "Finish now". It takes up to 20 saves and tries again those that failed within the
 * hour, so a second press while one is going or waits for its turn must not add a run.
 */
async function pressedRun(): Promise<FinishResult> {
	if (pressed) return nothingDone('busy');
	pressed = true;
	try {
		return (await ready()) ? await run('now') : nothingDone('no-access');
	} finally {
		pressed = false;
	}
}

/**
 * The automatic check. `due` leaves it out when the last one began less than 4 minutes ago:
 * two things start it, the alarm and any page that finishes loading. Safari may put an
 * extension nobody uses to sleep, and then a loading page is what wakes it.
 */
export async function checkWaiting(due: 'now' | 'when due' = 'when due'): Promise<void> {
	if (!isEnabled(await loadFinishState(store), true, SAFARI_STARTS_ON)) return;
	// Before the time is written down, so that the first check does not have to wait once access is given.
	if (!(await mayRead(FINISH_ORIGINS))) return;
	if (!(await told())) {
		// Safari has no notifications for an extension. A mark on the button asks for a look at the popup.
		await browser.action.setBadgeText({ text: '1' });
		return;
	}
	// Counted from the notice too, which leaves time to turn it off before the first tab.
	const last = Math.max(...(await Promise.all([store.get(CHECKED_KEY), store.get(TOLD_KEY)])).map((at) => (typeof at === 'number' ? at : 0)));
	const since = Date.now() - last;
	if (due === 'when due' && since >= 0 && since < CHECK_GAP_MS) return;
	await store.set(CHECKED_KEY, Date.now());
	await run('poll').catch((e) => console.warn('The check for waiting saves did not finish.', e));
}

// The switch was turned on in the popup within this time. Safari may ask for access only then.
const JUST_TURNED_ON_MS = 2 * 60_000;
let turnedOnAt = -Infinity;

async function setEnabled(enabled: boolean): Promise<void> {
	if (enabled) turnedOnAt = Date.now();
	const state = await loadFinishState(store);
	state.enabled = enabled;
	await saveFinishState(store, state);
	// Whoever turns it on has just read what it does, right beside the switch.
	if (enabled && !(await told())) await store.set(TOLD_KEY, Date.now());
}

/** Nothing happens on the iPhone and iPad: their manifest has no alarms (finish-support.ts). */
export function initSafariFinisher(): void {
	if (!finishSupported()) return;
	browser.tabs.onActivated.addListener(({ tabId }) => void letGo(tabId));
	leftTabClosed = closeLeftTab();
	void (async () => {
		// Making it again on every start would restart its 5 minutes each time.
		if (!(await browser.alarms.get(CHECK_ALARM))) browser.alarms.create(CHECK_ALARM, { periodInMinutes: CHECK_MINUTES });
	})();
	browser.alarms.onAlarm.addListener((alarm) => { if (alarm.name === CHECK_ALARM) void checkWaiting(); });
	browser.tabs.onUpdated.addListener((_id, change) => { if (change.status === 'complete') void checkWaiting(); });
	// Access given right after the switch was turned on: no need to wait for the next check. Any
	// other access keeps the minutes after the notice, which are there to turn it off.
	browser.permissions.onAdded?.addListener(() => void checkWaiting(Date.now() - turnedOnAt < JUST_TURNED_ON_MS ? 'now' : 'when due'));

	browser.runtime.onMessage.addListener((request: unknown, sender: unknown, sendResponse: (r?: any) => void): true | undefined => {
		const req = request as { action?: string; enabled?: boolean } | null;
		if (req?.action === 'finishSetEnabled' && ownPageSender(sender)) {
			void setEnabled(!!req.enabled).then(() => {
				sendResponse({ ok: true });
				if (req.enabled) void checkWaiting('now');
			}, (e) => sendResponse({ ok: false, error: String(e) }));
			return true;
		}
		// lazyreader.app asks before it shows its button.
		if (req?.action === 'finishReady' && trustedSender(sender)) {
			void ready().then((yes) => sendResponse({ ready: yes }));
			return true;
		}
		// A press on lazyreader.app. It works with the switch off too, as in the other browsers.
		if (req?.action === 'finishNow' && trustedSender(sender)) {
			pressedRun().then((result) => sendResponse({ ok: true, result }), (e) => sendResponse({ ok: false, error: String(e) }));
			return true;
		}
		return undefined;
	});
}
