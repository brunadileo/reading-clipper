// READ-181: finish "Waiting for full text" items from inside the user's own
// signed-in browser. Pure rules with injected dependencies (like sync-core.ts);
// the browser wiring is in waiting-runner.ts. The clipper only fetches links
// that listWaiting returned for this user's token (plan choice 17), and never
// reads, stores or sends a cookie.
import { checkFullText, isSafeFetchUrl, pickBestText } from './full-text-check';
import { FEED_MAX_ROUNDS, feedTextFits } from './feed-read';
import { fitReadingText } from './reading-sender';
import { CUT_OFF, isRunning, type Beat } from './sync-schedule';
import { ALL_CODES, LIST_PAGE, SKIP_LIMIT, type ProvideResult, type WaitingApi, type WaitingCode, type WaitingItem } from './waiting-api';
import { countWords, type SyncStore } from './sync-core';
import type { TranscriptRead } from './youtube-sync';

export const FINISH_KEY = 'finish:waiting';
export const AUTO_MIN_GAP_MS = 10 * 60 * 1000;
export const AUTO_LIMIT = 10;
export const NOW_LIMIT = 20;
export const MAX_ITEM_ATTEMPTS = 3;
// Automatic runs try an item at most once an hour; Sync now and web Finish now try everything.
export const ITEM_RETRY_MS = 60 * 60 * 1000;
// The last try comes a day after the second failure, so a site that is down for an
// evening, or a login that ran out, does not cost the save.
export const LAST_TRY_AFTER_MS = 24 * 60 * 60 * 1000;
// A save that is missing from an answer that could not have named it is remembered this long.
export const FORGET_AFTER_MS = 8 * 24 * 60 * 60 * 1000;
export const MAX_HTML_BYTES = 5_000_000;

// READ-48: the store build asks for these sites at run time (optional host
// permissions), once, with one click in Settings. Without the grant the
// finisher skips quietly.
export const FINISH_ORIGINS = ['https://*/*', 'http://*/*'];
// Firefox only: lets a page be read in a hidden tab instead of a window (waiting-runner.ts).
export const HIDE_TABS = 'tabHide';

// 'push' = a wake from the server; 'wake-rerun' = the one rerun at the end of a
// sequence that a wake found busy (no gap, the hourly per-item rule still applies).
// 'poll' = the 5 minute check. It runs beside the sync schedule and must not be
// felt by it: no gap of its own, and no trace in the time the gap is counted from.
export type FinishTrigger = 'startup' | 'idle' | 'alarm' | 'now' | 'push' | 'wake-rerun' | 'poll';

// The 5 minute check asks for saves only. Followed feeds stay on the sync schedule:
// a site that turns the server away should not see this browser every 5 minutes.
const POLL_CODES: readonly WaitingCode[] = ['needs_text', 'needs_transcript'];
// After YouTube stops answering, the 5 minute check leaves videos alone this long.
export const TRANSCRIPT_PAUSE_MS = 60 * 60 * 1000;

export interface FinishState {
	// null = default: on once a token is set.
	enabled: boolean | null;
	// For Settings. Holds nothing back: a run that died leaves it on.
	running: boolean;
	// The last sign of life of every run but the 5 minute check. The gap between
	// automatic runs is counted from here.
	lastAttemptAt: number | null;
	// The 5 minute check: when the last one ended, what came of it, and when one last
	// finished a save. Kept apart from the runs above for two reasons. A time that is never
	// 10 minutes old would refuse every scheduled run, and followed feeds, which only that
	// run asks for, would never be read again. And Settings tells about both: a check that
	// found nothing must not replace the result of a run that did something.
	lastCheckAt: number | null;
	lastCheckResult: string | null;
	checkFinishedAt: number | null;
	// When a run last gave up on YouTube transcripts because YouTube refused them or did not answer.
	transcriptsOffAt: number | null;
	lastRunAt: number | null;
	lastResult: string | null;
	lastError: string | null;
	// itemId -> failed attempts. What is forgotten, and when: stillKnown, below.
	attempts: Record<string, number>;
	// itemId -> transcript reads that got no definite answer (timeouts, 5xx, empty body).
	// SOFT_MISSES_PER_ATTEMPT of them cost one attempt, so a video that never answers
	// clearly still leaves the list in the end. Optional: older saved states lack it.
	softMisses?: Record<string, number>;
	// itemId -> when a run last tried it, forgotten like attempts.
	triedAt: Record<string, number>;
}

const SOFT_MISSES_PER_ATTEMPT = 3;

export const emptyFinishState = (): FinishState => ({
	enabled: null,
	running: false,
	lastAttemptAt: null,
	lastCheckAt: null,
	lastCheckResult: null,
	checkFinishedAt: null,
	transcriptsOffAt: null,
	lastRunAt: null,
	lastResult: null,
	lastError: null,
	attempts: {},
	softMisses: {},
	triedAt: {},
});

export async function loadFinishState(store: SyncStore): Promise<FinishState> {
	const saved = await store.get(FINISH_KEY);
	return { ...emptyFinishState(), ...(saved && typeof saved === 'object' ? saved : {}) };
}

export const saveFinishState = (store: SyncStore, s: FinishState) => store.set(FINISH_KEY, s);

export interface FetchedPage {
	status: number;
	html: string;
	finalUrl: string;
	// The answer is a file (a PDF, a download), not a page. Opening it would only start a download.
	isFile?: boolean;
}

export interface PageText {
	text: string;
	title: string;
	pageHtml?: string;
}

/**
 * Thrown by a page reader that had to stop for a reason that is not the save's: nothing it
 * has so far may be sent, and the try does not count as a failure.
 */
export class ReadGivenUp extends Error {}

export interface FinisherDeps {
	store: SyncStore;
	// Aborted when the run has used up its time. What it waits for then fails, which says nothing about a save.
	stop?: AbortSignal;
	api: WaitingApi;
	// True when a LazyReader token is saved.
	hasToken: () => Promise<boolean>;
	// True when the all-sites grant is held (always true in the default build). Omitted means yes.
	hasAccess?: () => Promise<boolean>;
	// False when there is no window in which a page could be read unnoticed. Automatic runs then wait. Omitted means yes.
	hasWindow?: () => Promise<boolean>;
	// Service-worker fetch with credentials 'include'. Throws on network failure, and ReadGivenUp when the page is not to be opened now.
	fetchPage: (url: string) => Promise<FetchedPage>;
	// HTML to article text (Defuddle in the offscreen document).
	// READ-249: also returns the page title Defuddle read.
	// READ-600: and the cleaned page HTML, sent beside the text ('' or absent when there is none to send).
	extractHtml: (html: string, url: string) => Promise<PageText>;
	// Fallback B (minimized window). Returns text and the tab's title, or null when it could not open the page.
	openForExtraction?: (url: string) => Promise<PageText | null>;
	// READ-38: reads a YouTube video's transcript in the browser (no window, no tab).
	// Omitted: needs_transcript items are left for the phone.
	readTranscript?: (videoId: string) => Promise<TranscriptRead>;
	// READ-414: the raw feed text from a minimized window, once the site's bot check has passed.
	// Null when it never did, or the page could not be opened. Omitted: feeds are read by fetch only.
	readFeedInWindow?: (url: string) => Promise<string | null>;
	// The kinds of saves this browser can finish. Omitted: all of them.
	codes?: readonly WaitingCode[];
	// How many saves an automatic run takes at most. Omitted: AUTO_LIMIT.
	autoLimit?: number;
	// True while a sync is going. The 5 minute check runs beside it.
	syncGoing?: () => boolean;
	sleep: (ms: number) => Promise<void>;
	now: () => number;
	random?: () => number;
}

export interface FinishResult {
	skipped: 'disabled' | 'no-token' | 'no-access' | 'busy' | 'throttled' | 'no-window' | null;
	finished: number;
	membersOnly: number;
	unreadable: number;
	retryLater: number;
	// YouTube answered 429, a bot check, or something not definite (timeout, 5xx): no more transcript reads this run.
	transcriptsBlocked: boolean;
	stopped: 'token' | 'rate-limited' | 'error' | null;
}

class StopRun extends Error {
	constructor(public reason: NonNullable<FinishResult['stopped']>, message: string) {
		super(message);
	}
}

const jitter = (deps: FinisherDeps, min: number, max: number) =>
	min + Math.floor((deps.random ? deps.random() : Math.random()) * (max - min + 1));

/** `startsOn`: what the switch says before anyone touched it. */
export function isEnabled(state: FinishState, hasToken: boolean, startsOn = true): boolean {
	return state.enabled ?? (hasToken && startsOn);
}

/** Pure: should a run start now? */
export function shouldRun(trigger: FinishTrigger, state: FinishState, hasToken: boolean, now: number, hasAccess = true): FinishResult['skipped'] {
	if (!hasAccess) return 'no-access';
	if (!hasToken) return 'no-token';
	if (trigger !== 'now' && !isEnabled(state, hasToken)) return 'disabled';
	// A push wake or its rerun has no gap: the 20 s collect pause and the hourly per-item rule hold it back.
	// The 5 minute check has none either: its own timer spaces it, and the per-item rule holds.
	if (trigger !== 'now' && trigger !== 'wake-rerun' && trigger !== 'push' && trigger !== 'poll') {
		if (state.lastAttemptAt !== null && now - state.lastAttemptAt < AUTO_MIN_GAP_MS) return 'throttled';
	}
	return null;
}

/** Pure: how long automatic runs leave an item alone after a try, by the failures it has so far. */
export const retryAfterMs = (failures: number): number => (failures === MAX_ITEM_ATTEMPTS - 1 ? LAST_TRY_AFTER_MS : ITEM_RETRY_MS);

/** Pure: the saves an automatic run leaves alone for now, the one that has rested longest first. */
export function restingSaves(state: FinishState, now: number): string[] {
	return Object.entries(state.triedAt)
		.filter(([id, at]) => now - at < retryAfterMs(state.attempts[id] ?? 0))
		.sort(([, a], [, b]) => a - b)
		.map(([id]) => id);
}

/**
 * Pure: whether what is known about a save is kept after an answer of the server.
 * - A save in the answer still waits.
 * - A try of the last hour is kept whatever the answer says: the save may be a feed, which
 *   the 5 minute check does not ask for, or come back to the list minutes after it left.
 * - One that was left out on request, or that had no place in a full answer, may still wait.
 *   So may any save when the question left out a kind (allKinds false). It is forgotten
 *   after 8 days. Forgetting it sooner would start its count of tries again, and it would
 *   never be given up.
 * - Any other save that is missing waits no more.
 */
export function stillKnown(items: WaitingItem[], skipped: readonly string[], triedAt: Record<string, number>, now: number, allKinds = true): (id: string) => boolean {
	const listed = new Set(items.map((i) => i.id));
	const leftOut = new Set(skipped);
	const full = items.filter((i) => i.code !== 'needs_feed').length >= LIST_PAGE;
	return (id) => {
		if (listed.has(id)) return true;
		const age = now - (triedAt[id] ?? 0);
		return age < ITEM_RETRY_MS || ((full || !allKinds || leftOut.has(id)) && age < FORGET_AFTER_MS);
	};
}

const keepOnly = <T>(entries: Record<string, T>, keep: (id: string) => boolean): Record<string, T> =>
	Object.fromEntries(Object.entries(entries).filter(([id]) => keep(id)));

const TOKEN_REFUSED = 'Lazy Reader did not accept the token. Copy it again from Lazy Reader, Settings.';

/** Check a LazyReader answer; stop the run on 401, 429, 5xx or no answer. */
function guard(r: { ok: boolean; status?: number; error?: string }): void {
	if (r.status === 401) throw new StopRun('token', TOKEN_REFUSED);
	if (r.status === 429) throw new StopRun('rate-limited', 'Lazy Reader asked us to slow down. Next run retries.');
	if ((r.status ?? 0) >= 500 || (!r.ok && r.status === undefined)) throw new StopRun('error', r.error || 'Lazy Reader could not be reached. Next run retries.');
}

/** Video id of a watch link on youtube.com, or null. */
export function youtubeVideoId(url: string): string | null {
	try {
		const u = new URL(url);
		if (u.protocol !== 'https:' || (u.hostname !== 'youtube.com' && !u.hostname.endsWith('.youtube.com'))) return null;
		const id = u.searchParams.get('v') ?? '';
		return /^[\w-]{6,20}$/.test(id) ? id : null;
	} catch {
		return null;
	}
}

const MAX_TITLE_CHARS = 300;

/** Pure: a page title fit to send. Empty when blank or when it is just a link (this one or another form of it). */
export function cleanTitle(title: string | undefined | null, url: string): string {
	const t = (title ?? '').trim();
	if (t === url.trim() || /^https?:\/\/\S*$/i.test(t)) return '';
	return t.slice(0, MAX_TITLE_CHARS).trim();
}

/** Text, title and page HTML for one item: worker fetch first, minimized window only when that fails the check. */
async function gatherText(deps: FinisherDeps, url: string): Promise<PageText> {
	let fetched = '';
	let fetchedTitle = '';
	let fetchedHtml = '';
	let stop = false;
	let isFile = false;
	try {
		const page = await deps.fetchPage(url);
		isFile = !!page.isFile;
		// Gone, or redirected to a link we must not read: no window either,
		// since the window would follow the same redirect.
		if (page.status === 404 || page.status === 410 || !isSafeFetchUrl(page.finalUrl || url)) stop = true;
		else if (page.status >= 200 && page.status < 300 && page.html && page.html.length <= MAX_HTML_BYTES) {
			const x = await deps.extractHtml(page.html, page.finalUrl || url);
			fetched = x.text.trim();
			fetchedTitle = x.title;
			fetchedHtml = x.pageHtml ?? '';
		}
	} catch (e) {
		if (e instanceof ReadGivenUp) throw e;
		fetched = '';
		fetchedTitle = '';
	}
	if (stop) return { text: '', title: '' };
	if (checkFullText(fetched).ok || isFile || !deps.openForExtraction) return { text: fetched, title: cleanTitle(fetchedTitle, url), pageHtml: fetchedHtml };
	let opened: PageText | null = null;
	try {
		opened = await deps.openForExtraction(url);
	} catch (e) {
		if (e instanceof ReadGivenUp) throw e;
		opened = null;
	}
	const openedText = (opened?.text ?? '').trim();
	const openedTitle = opened?.title ?? '';
	const text = pickBestText(fetched, openedText);
	// Title from the path whose text won; the other path's title when that one has none.
	const [first, second] = text === fetched ? [fetchedTitle, openedTitle] : [openedTitle, fetchedTitle];
	// The HTML is always the page the text came from: the other path's page may be the wall.
	const pageHtml = text === fetched ? fetchedHtml : opened?.pageHtml ?? '';
	return { text, title: cleanTitle(first, url) || cleanTitle(second, url), pageHtml };
}

/**
 * READ-414: one followed site's feed. Worker fetch first; any answer that is not a
 * readable 2xx opens the window read. Follows needs_device links, at most 3 rounds.
 * Returns true when the server took a feed. A failed read costs no attempt: feeds
 * are not items, so there is nothing to mark unreadable.
 */
async function readFeed(deps: FinisherDeps, item: WaitingItem): Promise<boolean> {
	let url = item.url;
	for (let round = 0; round < FEED_MAX_ROUNDS; round++) {
		if (!isSafeFetchUrl(url)) return false;
		let text: string | null = null;
		try {
			const page = await deps.fetchPage(url);
			if (!isSafeFetchUrl(page.finalUrl || url)) return false;
			if (page.status >= 200 && page.status < 300 && feedTextFits(page.html)) text = page.html;
		} catch {
			text = null;
		}
		if (text === null && deps.readFeedInWindow) {
			try {
				const read = await deps.readFeedInWindow(url);
				if (feedTextFits(read)) text = read;
			} catch {
				text = null;
			}
		}
		if (text === null) return false;
		const sent = await deps.api.provideFeedText(item.id, text);
		guard(sent);
		if (!sent.ok) {
			// 404 stays retry-later (EC-13); the status is kept so a 404/409/422 can be traced.
			console.warn(`Feed text not accepted for ${item.id}: status ${sent.status}`);
			return false;
		}
		if (!sent.needsDevice) return true;
		url = sent.needsDevice;
	}
	// Still being sent elsewhere after 3 rounds: the next run starts again from the server's row.
	return false;
}

/** The result of a run that has done nothing yet, or that was left out. */
export const nothingDone = (skipped: FinishResult['skipped'] = null): FinishResult =>
	({ skipped, finished: 0, membersOnly: 0, unreadable: 0, retryLater: 0, transcriptsBlocked: false, stopped: null });

/** One finish run. Never throws; the outcome goes to state and the result. */
export async function runFinisher(deps: FinisherDeps, trigger: FinishTrigger): Promise<FinishResult> {
	const result = nothingDone();
	const state = await loadFinishState(deps.store);
	// Without access nobody is asked for anything, also not the app that holds the sign-in in Safari.
	const hasAccess = deps.hasAccess ? await deps.hasAccess() : true;
	const hasToken = hasAccess && await deps.hasToken();
	result.skipped = shouldRun(trigger, state, hasToken, deps.now(), hasAccess);
	if (!result.skipped && trigger !== 'now' && deps.hasWindow && !(await deps.hasWindow())) result.skipped = 'no-window';
	if (result.skipped) return result;

	const poll = trigger === 'poll';
	const signOfLife = () => { if (!poll) state.lastAttemptAt = deps.now(); };
	const endIfStopped = () => { if (deps.stop?.aborted) throw deps.stop.reason; };
	// The switch may be flipped in Settings while a run holds its copy of the state: the stored one wins.
	const save = async () => {
		state.enabled = (await loadFinishState(deps.store)).enabled;
		await saveFinishState(deps.store, state);
	};

	if (!poll) state.running = true;
	signOfLife();
	await save();

	const limit = trigger === 'now' ? NOW_LIMIT : deps.autoLimit ?? AUTO_LIMIT;
	let problem = '';
	try {
		// The server names the oldest saves, a page at most, so saves that rest would take the places of newer ones.
		const skip = trigger === 'now' ? [] : restingSaves(state, deps.now()).slice(0, SKIP_LIMIT);
		// Videos that are left alone would take the same places, so they are not asked for: for an hour after
		// YouTube refused, and by the check while a sync goes on, which may be reading YouTube itself.
		const refusedLately = state.transcriptsOffAt !== null && deps.now() - state.transcriptsOffAt < TRANSCRIPT_PAUSE_MS;
		const noVideos = trigger !== 'now' && (refusedLately || (poll && !!deps.syncGoing?.()));
		const codes = (poll ? POLL_CODES : ALL_CODES).filter((c) => (!noVideos || c !== 'needs_transcript') && (deps.codes?.includes(c) ?? true));
		const listed = await deps.api.list({ ...(poll || noVideos || deps.codes ? { codes } : {}), ...(trigger === 'now' ? { manual: true } : {}), ...(skip.length ? { skip } : {}) });
		guard(listed);
		if (!listed.ok) throw new StopRun('error', listed.error || 'Could not read the waiting list');
		const keep = stillKnown(listed.items, skip, state.triedAt, deps.now(), !noVideos);
		state.attempts = keepOnly(state.attempts, keep);
		state.softMisses = keepOnly(state.softMisses ?? {}, keep);
		state.triedAt = keepOnly(state.triedAt, keep);
		await save();

		const settle = async (id: string, r: ProvideResult): Promise<void> => {
			guard(r);
			if (!r.ok) { // 400/404/409 and the like: this item cannot be finished right now
				state.attempts[id] = (state.attempts[id] ?? 0) + 1;
				result.retryLater++;
				return;
			}
			delete state.attempts[id];
			if (r.outcome === 'members_only') result.membersOnly++;
			else result.finished++;
		};

		// Transcript items only when this browser can read them; automatic runs
		// (push included) leave an item alone for an hour after a try, and for a day before its last one.
		const auto = trigger !== 'now';
		const todo = listed.items
			.filter((i) => i.code !== 'needs_transcript' || (!!deps.readTranscript && !noVideos))
			.filter((i) => { const t = state.triedAt[i.id]; return !auto || t === undefined || deps.now() - t >= retryAfterMs(state.attempts[i.id] ?? 0); });

		let taken = 0;
		let transcriptsOff = false;
		const stopTranscripts = () => { transcriptsOff = true; state.transcriptsOffAt = deps.now(); };
		let unclearInRow = 0;
		// Written down before the read: a background that is stopped during it must not read the same save again minutes later.
		const markTried = async (id: string) => { state.triedAt[id] = deps.now(); await save(); };
		for (const item of todo) {
			// YouTube refused in this run, or a sync began beside this check. Not the fault of this video: no
			// attempt counted, not marked as tried, and it takes no place from the saves after it. One that is
			// given up needs no read.
			if (item.code === 'needs_transcript' && (transcriptsOff || (poll && deps.syncGoing?.())) && (state.attempts[item.id] ?? 0) < MAX_ITEM_ATTEMPTS) continue;
			if (++taken > limit) break;
			if (taken > 1) await deps.sleep(jitter(deps, 2000, 4000));
			endIfStopped();
			signOfLife();

			// READ-414: a followed site's feed. Before the transcript branch; never touches attempts or markUnreadable.
			if (item.code === 'needs_feed') {
				await markTried(item.id);
				if (await readFeed(deps, item)) result.finished++; else result.retryLater++;
				await save();
				continue;
			}

			// YouTube: the transcript is read in the browser; the page itself is never fetched.
			if (item.code === 'needs_transcript') {
				// Given up on earlier but the mark was refused: retry the mark, no new read.
				let giveUp = (state.attempts[item.id] ?? 0) >= MAX_ITEM_ATTEMPTS;
				await markTried(item.id);
				if (!giveUp) {
					const videoId = youtubeVideoId(item.url);
					let text: string | null = null;
					let videoTitle = '';
					let channel = '';
					let definite = true;
					if (videoId) {
						try {
							const t = await deps.readTranscript!(videoId);
							text = t.text;
							videoTitle = cleanTitle(t.title, item.url);
							channel = (t.author ?? '').trim();
							if (t.blocked) { definite = false; stopTranscripts(); result.transcriptsBlocked = true; }
							else if (t.transient) definite = false;
						} catch {
							definite = false;
						}
						endIfStopped();
						// Two unclear answers in a row look like an outage: stop reading for this run.
						// One alone may be this video, so the next item still gets its read.
						if (definite || text) unclearInRow = 0;
						else if (!transcriptsOff && ++unclearInRow >= 2) stopTranscripts();
						if (!definite && !text && !result.transcriptsBlocked) {
							const misses = (state.softMisses![item.id] ?? 0) + 1;
							if (misses >= SOFT_MISSES_PER_ATTEMPT) {
								delete state.softMisses![item.id];
								definite = true; // counts as one attempt below
							} else state.softMisses![item.id] = misses;
						}
					}
					if (text) {
						await settle(item.id, await deps.api.provideText(item.id, fitReadingText(text), videoTitle, channel || undefined));
						await save();
						continue;
					}
					// Only a definite answer (no captions, too short, cannot be played, no video id) costs an attempt.
					if (definite) state.attempts[item.id] = (state.attempts[item.id] ?? 0) + 1;
					giveUp = (state.attempts[item.id] ?? 0) >= MAX_ITEM_ATTEMPTS;
				}
				if (giveUp) {
					// The item becomes failed ("No transcript") and leaves the waiting list.
					const r = await deps.api.markUnreadable(item.id);
					guard(r);
					if (r.ok) { delete state.attempts[item.id]; result.unreadable++; } else result.retryLater++;
				} else {
					result.retryLater++;
				}
				await save();
				continue;
			}
			await markTried(item.id);

			// A link we must not open is given up on without a fetch.
			if (!isSafeFetchUrl(item.url) || (state.attempts[item.id] ?? 0) >= MAX_ITEM_ATTEMPTS) {
				const r = await deps.api.markUnreadable(item.id);
				guard(r);
				if (r.ok) { delete state.attempts[item.id]; result.unreadable++; } else result.retryLater++;
				await save();
				continue;
			}

			let page: PageText;
			try {
				page = await gatherText(deps, item.url);
			} catch (e) {
				if (!(e instanceof ReadGivenUp)) throw e;
				result.retryLater++;
				await save();
				continue;
			}
			endIfStopped();
			const { text, title, pageHtml } = page;
			if (!text || countWords(text) === 0) {
				state.attempts[item.id] = (state.attempts[item.id] ?? 0) + 1;
				if (state.attempts[item.id] >= MAX_ITEM_ATTEMPTS) {
					const r = await deps.api.markUnreadable(item.id);
					guard(r);
					if (r.ok) { delete state.attempts[item.id]; result.unreadable++; } else result.retryLater++;
				} else {
					result.retryLater++;
				}
				await save();
				continue;
			}
			// The server judges teaser or whole; a teaser comes back as members_only.
			await settle(item.id, await deps.api.provideText(item.id, fitReadingText(text), title, undefined, pageHtml || undefined));
			await save();
		}
		if (!poll) state.lastError = null;
	} catch (e) {
		const stop = e instanceof StopRun ? e : new StopRun('error', e instanceof Error ? e.message : String(e));
		result.stopped = stop.reason;
		problem = stop.message;
		if (!poll) state.lastError = stop.message;
	}
	if (poll) {
		state.lastCheckAt = deps.now();
		state.lastCheckResult = checkResult(result, problem);
		if (result.finished > 0) state.checkFinishedAt = state.lastCheckAt;
		await save();
		return result;
	}
	state.running = false;
	state.lastRunAt = deps.now();
	state.lastResult = `${result.finished} finished, ${result.membersOnly} members only, ${result.unreadable} could not be opened`;
	await save();
	return result;
}

/** Pure: what a 5 minute check did, in a few words. */
function checkResult(r: FinishResult, problem: string): string {
	const did = [
		r.finished ? `${r.finished} finished` : '',
		r.membersOnly ? `${r.membersOnly} members only` : '',
		r.unreadable ? `${r.unreadable} could not be opened` : '',
		r.retryLater ? `${r.retryLater} not readable yet` : '',
	].filter(Boolean).join(', ');
	if (problem) return `${did ? `${did}, then it ` : ''}failed. ${problem}`;
	return did || 'nothing to read';
}

/** Pure: the finisher is meant to run (on by default or switched on) but the all-sites grant is missing. */
export function finishNeedsAccess(s: FinishState, hasToken: boolean, hasAccess: boolean): boolean {
	return hasToken && isEnabled(s, hasToken) && !hasAccess;
}

/**
 * Pure: the line in Settings about the runs that come with a sync. The 5 minute check has a
 * line of its own (describeCheck), so this one says which runs it is about.
 */
export function describeFinishStatus(s: FinishState, hasToken: boolean, beat: Beat | null, now: number, hasAccess = true): string {
	if (!hasToken) return 'Connect to Lazy Reader first (see Connection).';
	if (!hasAccess) return 'Off until you allow access to the sites you save from.';
	if (!isEnabled(s, hasToken)) return 'Off';
	if (isRunning(s, beat, now)) return 'Finishing...';
	if (s.running) return CUT_OFF;
	if (s.lastError) return `The last sync could not finish articles: ${s.lastError}`;
	if (s.lastRunAt === null) return 'Not part of a sync yet';
	return `Last sync ${ago(now - s.lastRunAt)}${s.lastResult ? ` (${s.lastResult})` : ''}`;
}

/** Pure: the line in Settings about the 5 minute check. Empty while the switch is off. */
export function describeCheck(s: FinishState, on: boolean, now: number): string {
	if (!on) return '';
	if (s.lastCheckAt === null) return 'No 5 minute check yet';
	const finished = s.checkFinishedAt !== null && s.checkFinishedAt !== s.lastCheckAt ? `. A check last finished a save ${ago(now - s.checkFinishedAt)}` : '';
	return `Last 5 minute check ${ago(now - s.lastCheckAt)}: ${s.lastCheckResult}${finished}`;
}

function ago(ms: number): string {
	const mins = Math.max(0, Math.round(ms / 60000));
	return mins < 1 ? 'just now' : mins < 60 ? `${mins} min ago` : mins < 1440 ? `${Math.round(mins / 60)} h ago` : `${Math.round(mins / 1440)} d ago`;
}
