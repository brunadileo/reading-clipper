// READ-181: finish "Waiting for full text" items from inside the user's own
// signed-in browser. Pure rules with injected dependencies (like sync-core.ts);
// the browser wiring is in waiting-runner.ts. The clipper only fetches links
// that listWaiting returned for this user's token (plan choice 17), and never
// reads, stores or sends a cookie.
import { checkFullText, isSafeFetchUrl, pickBestText } from './full-text-check';
import { FEED_MAX_ROUNDS, feedTextFits } from './feed-read';
import { fitReadingText } from './reading-sender';
import type { ProvideResult, WaitingApi, WaitingCode, WaitingItem } from './waiting-api';
import { countWords, type SyncStore } from './sync-core';
import type { TranscriptRead } from './youtube-sync';

export const FINISH_KEY = 'finish:waiting';
export const AUTO_MIN_GAP_MS = 10 * 60 * 1000;
export const STALE_LOCK_MS = 15 * 60 * 1000;
export const AUTO_LIMIT = 10;
export const NOW_LIMIT = 20;
export const MAX_ITEM_ATTEMPTS = 3;
// Automatic runs try an item at most once an hour; Sync now and web Finish now try everything.
export const ITEM_RETRY_MS = 60 * 60 * 1000;
// The last try comes a day after the second failure, so a site that is down for an
// evening, or a login that ran out, does not cost the save.
export const LAST_TRY_AFTER_MS = 24 * 60 * 60 * 1000;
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
	running: boolean;
	// The last sign of life of every run but the 5 minute check. The gap between
	// automatic runs is counted from here.
	lastAttemptAt: number | null;
	// The lock of the 5 minute check: its last sign of life, null when none runs. Kept
	// apart from running and lastAttemptAt for two reasons. A time that is never 10
	// minutes old would refuse every scheduled run, and followed feeds, which only that
	// run asks for, would never be read again. And Settings tells about those runs: a
	// check that found nothing must not replace the result of one that did something.
	checkAliveAt: number | null;
	// When the 5 minute check last finished a save. The only thing Settings tells about it.
	checkFinishedAt: number | null;
	// The last check was turned away because of the token. Only a person can fix that, so Settings says it.
	checkRefused: boolean;
	// When a run last gave up on YouTube transcripts because YouTube refused them or did not answer.
	transcriptsOffAt: number | null;
	lastRunAt: number | null;
	lastResult: string | null;
	lastError: string | null;
	// itemId -> failed attempts, pruned to the ids the last listWaiting returned.
	attempts: Record<string, number>;
	// itemId -> transcript reads that got no definite answer (timeouts, 5xx, empty body).
	// SOFT_MISSES_PER_ATTEMPT of them cost one attempt, so a video that never answers
	// clearly still leaves the list in the end. Optional: older saved states lack it.
	softMisses?: Record<string, number>;
	// itemId -> when an automatic run last tried it, pruned like attempts.
	triedAt: Record<string, number>;
	waitingCount: number | null;
}

const SOFT_MISSES_PER_ATTEMPT = 3;

export const emptyFinishState = (): FinishState => ({
	enabled: null,
	running: false,
	lastAttemptAt: null,
	checkAliveAt: null,
	checkFinishedAt: null,
	checkRefused: false,
	transcriptsOffAt: null,
	lastRunAt: null,
	lastResult: null,
	lastError: null,
	attempts: {},
	softMisses: {},
	triedAt: {},
	waitingCount: null,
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
	api: WaitingApi;
	// True when a LazyReader token is saved.
	hasToken: () => Promise<boolean>;
	// True when the all-sites grant is held (always true in the default build). Omitted means yes.
	hasAccess?: () => Promise<boolean>;
	// False when there is no window in which a page could be read unnoticed. Automatic runs then wait. Omitted means yes.
	hasWindow?: () => Promise<boolean>;
	// Service-worker fetch with credentials 'include'. Throws on network failure.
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

export function isEnabled(state: FinishState, hasToken: boolean): boolean {
	return state.enabled ?? hasToken;
}

// A run that died leaves its lock behind, so a lock counts only while it is fresh.
const isFresh = (at: number | null, now: number): boolean => at !== null && now - at < STALE_LOCK_MS;

/** Pure: a run that Settings tells about is going (every run but the 5 minute check). */
const isFinishing = (s: FinishState, now: number): boolean => s.running && isFresh(s.lastAttemptAt, now);

/** Pure: should a run start now? */
export function shouldRun(trigger: FinishTrigger, state: FinishState, hasToken: boolean, now: number, hasAccess = true): FinishResult['skipped'] {
	if (!hasToken) return 'no-token';
	if (!hasAccess) return 'no-access';
	if (trigger !== 'now' && !isEnabled(state, hasToken)) return 'disabled';
	if (isFinishing(state, now) || isFresh(state.checkAliveAt, now)) return 'busy';
	// A push wake or its rerun has no gap: the 20 s collect pause and the hourly per-item rule hold it back.
	// The 5 minute check has none either: its own timer spaces it, and the per-item rule holds.
	if (trigger !== 'now' && trigger !== 'wake-rerun' && trigger !== 'push' && trigger !== 'poll') {
		if (state.lastAttemptAt !== null && now - state.lastAttemptAt < AUTO_MIN_GAP_MS) return 'throttled';
	}
	return null;
}

/** Pure: how long automatic runs leave an item alone after a try, by the failures it has so far. */
export const retryAfterMs = (failures: number): number => (failures === MAX_ITEM_ATTEMPTS - 1 ? LAST_TRY_AFTER_MS : ITEM_RETRY_MS);

/** Pure: which attempts survive a fresh listWaiting. */
export function pruneAttempts<T>(attempts: Record<string, T>, items: WaitingItem[]): Record<string, T> {
	const ids = new Set(items.map((i) => i.id));
	const out: Record<string, T> = {};
	for (const [id, n] of Object.entries(attempts)) if (ids.has(id)) out[id] = n;
	return out;
}

/**
 * Pure: the tries to remember after the 5 minute check. Its list has no feeds, so an
 * id that is missing may be a feed tried minutes ago; forgetting that try would let
 * a push read the feed again within the hour. Older tries hold nothing back and go.
 */
export function pruneTriesAfterPoll(triedAt: Record<string, number>, items: WaitingItem[], now: number): Record<string, number> {
	const recent = Object.entries(triedAt).filter(([, at]) => now - at < ITEM_RETRY_MS);
	return { ...pruneAttempts(triedAt, items), ...Object.fromEntries(recent) };
}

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
	} catch {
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

/** One finish run. Never throws; the outcome goes to state and the result. */
export async function runFinisher(deps: FinisherDeps, trigger: FinishTrigger): Promise<FinishResult> {
	const result: FinishResult = { skipped: null, finished: 0, membersOnly: 0, unreadable: 0, retryLater: 0, transcriptsBlocked: false, stopped: null };
	const state = await loadFinishState(deps.store);
	const hasToken = await deps.hasToken();
	const hasAccess = deps.hasAccess ? await deps.hasAccess() : true;
	result.skipped = shouldRun(trigger, state, hasToken, deps.now(), hasAccess);
	if (!result.skipped && trigger !== 'now' && deps.hasWindow && !(await deps.hasWindow())) result.skipped = 'no-window';
	if (result.skipped) return result;

	const poll = trigger === 'poll';
	const signOfLife = () => {
		if (poll) state.checkAliveAt = deps.now();
		else state.lastAttemptAt = deps.now();
	};
	// The switch may be flipped in Settings while a run holds its copy of the state: the stored one wins.
	const save = async () => {
		state.enabled = (await loadFinishState(deps.store)).enabled;
		await saveFinishState(deps.store, state);
	};

	if (!poll) state.running = true;
	signOfLife();
	await save();

	const limit = trigger === 'now' ? NOW_LIMIT : AUTO_LIMIT;
	try {
		const listed = await deps.api.list({ ...(poll ? { codes: POLL_CODES } : {}), ...(trigger === 'now' ? { manual: true } : {}) });
		guard(listed);
		if (!listed.ok) throw new StopRun('error', listed.error || 'Could not read the waiting list');
		state.attempts = pruneAttempts(state.attempts, listed.items);
		state.softMisses = pruneAttempts(state.softMisses ?? {}, listed.items);
		state.triedAt = poll
			? pruneTriesAfterPoll(state.triedAt ?? {}, listed.items, deps.now())
			: pruneAttempts(state.triedAt ?? {}, listed.items);
		if (!poll) state.waitingCount = listed.items.length;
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
		const videosPaused = poll && state.transcriptsOffAt !== null && deps.now() - state.transcriptsOffAt < TRANSCRIPT_PAUSE_MS;
		const todo = listed.items
			.filter((i) => i.code !== 'needs_transcript' || (!!deps.readTranscript && !videosPaused))
			.filter((i) => { const t = state.triedAt[i.id]; return !auto || t === undefined || deps.now() - t >= retryAfterMs(state.attempts[i.id] ?? 0); })
			.slice(0, limit);

		let first = true;
		let transcriptsOff = false;
		const stopTranscripts = () => { transcriptsOff = true; state.transcriptsOffAt = deps.now(); };
		let unclearInRow = 0;
		for (const item of todo) {
			if (!first) await deps.sleep(jitter(deps, 2000, 4000));
			first = false;
			// Heartbeat: a long run keeps its lock fresh (stale after 15 min).
			signOfLife();

			// READ-414: a followed site's feed. Before the transcript branch; never touches attempts or markUnreadable.
			if (item.code === 'needs_feed') {
				state.triedAt[item.id] = deps.now();
				if (await readFeed(deps, item)) result.finished++; else result.retryLater++;
				await save();
				continue;
			}

			// YouTube: the transcript is read in the browser; the page itself is never fetched.
			if (item.code === 'needs_transcript') {
				// Given up on earlier but the mark was refused: retry the mark, no new read.
				let giveUp = (state.attempts[item.id] ?? 0) >= MAX_ITEM_ATTEMPTS;
				// Not this item's fault: no attempt counted and not marked as tried, so the next run reads it.
				if (!giveUp && transcriptsOff) continue;
				state.triedAt[item.id] = deps.now();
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
			state.triedAt[item.id] = deps.now();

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
		state.checkRefused = false;
	} catch (e) {
		const stop = e instanceof StopRun ? e : new StopRun('error', e instanceof Error ? e.message : String(e));
		result.stopped = stop.reason;
		if (!poll) state.lastError = stop.message;
		state.checkRefused = poll && stop.reason === 'token';
	}
	if (poll) {
		state.checkAliveAt = null;
		if (result.finished > 0) state.checkFinishedAt = deps.now();
		await save();
		return result;
	}
	state.running = false;
	state.lastRunAt = deps.now();
	state.lastResult = `${result.finished} finished, ${result.membersOnly} members only, ${result.unreadable} could not be opened`;
	await save();
	return result;
}

/** Pure: the finisher is meant to run (on by default or switched on) but the all-sites grant is missing. */
export function finishNeedsAccess(s: FinishState, hasToken: boolean, hasAccess: boolean): boolean {
	return hasToken && isEnabled(s, hasToken) && !hasAccess;
}

/** Pure: the status line for the settings page. */
export function describeFinishStatus(s: FinishState, hasToken: boolean, now: number, hasAccess = true): string {
	const line = finishStatusLine(s, hasToken, now, hasAccess);
	return line.charAt(0).toUpperCase() + line.slice(1);
}

function finishStatusLine(s: FinishState, hasToken: boolean, now: number, hasAccess: boolean): string {
	if (!hasToken) return 'Connect to Lazy Reader first (see Connection).';
	if (!hasAccess) return 'Off until you allow access to the sites you save from.';
	if (!isEnabled(s, hasToken)) return 'Off';
	if (isFinishing(s, now)) return 'Finishing...';
	if (s.checkRefused) return `last check failed: ${TOKEN_REFUSED}`;
	// Only a check that finished something since the last run has news.
	const checked = s.checkFinishedAt !== null && s.checkFinishedAt > (s.lastRunAt ?? 0) ? `finished a save ${ago(now - s.checkFinishedAt)}` : '';
	if (s.lastRunAt === null && checked) return checked;
	const waiting = s.waitingCount === null ? '' : `${s.waitingCount} waiting, `;
	const since = checked ? `. The 5 minute check ${checked}` : '';
	if (s.lastError) return `${waiting}last run failed: ${s.lastError}${since}`;
	if (s.lastRunAt === null) return `${waiting}no run yet`;
	return `${waiting}last run ${ago(now - s.lastRunAt)}${s.lastResult ? ` (${s.lastResult})` : ''}${since}`;
}

function ago(ms: number): string {
	const mins = Math.max(0, Math.round(ms / 60000));
	return mins < 1 ? 'just now' : mins < 60 ? `${mins} min ago` : mins < 1440 ? `${Math.round(mins / 60)} h ago` : `${Math.round(mins / 1440)} d ago`;
}
