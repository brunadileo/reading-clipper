// Finishing waiting saves in Safari on the Mac. Background only. The rules of a run are
// those of the other browsers (waiting-finisher.ts). What differs is here:
// - The app talks to Lazy Reader, with its own sign-in (safari-app.ts).
// - A page is read in a tab behind the open one. Safari cannot hide a tab, and it brings
//   every new window to the front.
// - A request from the background carries no sign-in, so what it brings is never the text.
//   It only tells that a page is gone, is a file, or leads to a place that must not be read.
// - There is no settings page, and no sync whose schedule this could be a part of.
import browser from './browser-polyfill';
import { finishSupported } from './finish-support';
import { isSafeFetchUrl } from './full-text-check';
import { runLimited } from './job-limit';
import { REQUEST_LIMIT_MS } from './limited-fetch';
import { startBeating } from './run-alive';
import { appConnected, askThroughApp, type NativeSend } from './safari-app';
import { SAFARI_STARTS_ON, SAFARI_TABS_PER_CHECK } from './safari-finish-options';
import { waitingApi } from './waiting-api';
import { FINISH_ORIGINS, isEnabled, loadFinishState, ReadGivenUp, saveFinishState, type FinisherDeps, type FinishTrigger, type PageText } from './waiting-finisher';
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
		stillOurs: async () => !taken && !!(await browser.tabs.get(tabId).catch(() => null)),
		close: async () => {
			browser.tabs.onActivated.removeListener(onActivated);
			if (taken) return;
			await browser.tabs.remove(tabId).catch(() => {});
			await forget(TAB_KEY);
		},
	};
}

/** Closes a tab that a background left open when it stopped in the middle, unless someone is looking at it. */
async function closeLeftTab(): Promise<void> {
	try {
		const tabId = (await (chrome as any).storage?.session?.get(TAB_KEY))?.[TAB_KEY];
		if (typeof tabId !== 'number') return;
		if (!(await browser.tabs.get(tabId)).active) await browser.tabs.remove(tabId);
	} catch { /* closed already */ }
	await forget(TAB_KEY);
}
let leftTabClosed: Promise<void> = Promise.resolve();

async function readInTab(url: string): Promise<PageText | null> {
	// Safari lets a reader refuse one site. That says nothing about the save, so it is not a failed try.
	const { protocol, hostname } = new URL(url);
	if (!(await mayRead([`${protocol}//${hostname}/*`]))) throw new ReadGivenUp('This site is not allowed');
	const opened = await openTabBehind(url);
	// The background has no DOM here, so the page turns its own article into text.
	return opened && readArticle(opened, 'in the page');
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
		fetchPage: async (url) => ({ ...(await fetchPage(url, false)), html: '' }),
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

/**
 * The automatic check. `due` leaves it out when the last one began less than 4 minutes ago:
 * two things start it, the alarm and any page that finishes loading. Safari may put an
 * extension nobody uses to sleep, and then a loading page is what wakes it.
 */
export async function checkWaiting(due: 'now' | 'when due' = 'when due'): Promise<void> {
	if (!isEnabled(await loadFinishState(store), true, SAFARI_STARTS_ON)) return;
	// Before the time is written down, so that the first check does not have to wait once access is given.
	if (!(await mayRead(FINISH_ORIGINS))) return;
	const last = await store.get(CHECKED_KEY);
	const since = Date.now() - (typeof last === 'number' ? last : 0);
	if (due === 'when due' && since >= 0 && since < CHECK_GAP_MS) return;
	await store.set(CHECKED_KEY, Date.now());
	await run('poll').catch((e) => console.warn('The check for waiting saves did not finish.', e));
}

async function setEnabled(enabled: boolean): Promise<void> {
	const state = await loadFinishState(store);
	state.enabled = enabled;
	await saveFinishState(store, state);
}

/** Nothing happens on the iPhone and iPad: their manifest has no alarms (finish-support.ts). */
export function initSafariFinisher(): void {
	if (!finishSupported()) return;
	leftTabClosed = closeLeftTab();
	void (async () => {
		// Making it again on every start would restart its 5 minutes each time.
		if (!(await browser.alarms.get(CHECK_ALARM))) browser.alarms.create(CHECK_ALARM, { periodInMinutes: CHECK_MINUTES });
	})();
	browser.alarms.onAlarm.addListener((alarm) => { if (alarm.name === CHECK_ALARM) void checkWaiting(); });
	browser.tabs.onUpdated.addListener((_id, change) => { if (change.status === 'complete') void checkWaiting(); });
	// Access that was just given: no need to wait for the next check.
	browser.permissions.onAdded?.addListener(() => void checkWaiting('now'));

	browser.runtime.onMessage.addListener((request: unknown, sender: unknown, sendResponse: (r?: any) => void): true | undefined => {
		const req = request as { action?: string; enabled?: boolean } | null;
		if (req?.action === 'finishSetEnabled' && ownPageSender(sender)) {
			void setEnabled(!!req.enabled).then(() => {
				sendResponse({ ok: true });
				if (req.enabled) void checkWaiting('now');
			}, (e) => sendResponse({ ok: false, error: String(e) }));
			return true;
		}
		// A press on lazyreader.app. It works with the switch off too, as in the other browsers.
		if (req?.action === 'finishNow' && trustedSender(sender)) {
			run('now').then((result) => sendResponse({ ok: true, result }), (e) => sendResponse({ ok: false, error: String(e) }));
			return true;
		}
		return undefined;
	});
}
