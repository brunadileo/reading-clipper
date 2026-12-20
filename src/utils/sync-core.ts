// Shared pieces of the Substack, Instagram and Medium syncs (READ-37, READ-39, READ-36).
// Pure TypeScript with injected storage, fetch and timers, so the rules are
// unit-testable. No browser API is imported here.

export type SyncService = 'substack' | 'instagram' | 'youtube' | 'medium' | 'reddit' | 'x' | 'threads' | 'linkedin' | 'tiktok';

/** READ-581: where one list of a network (X likes, a TikTok collection) stands. */
export interface ListCursor {
	// Where "Load older" continues in this list.
	older: string | null;
	exhausted: boolean;
	// The list has had its first read.
	started: boolean;
	// Reads that stopped before their end (the network failed after a page was in) and the
	// next page each still owes, newest first. A later sync reads them after its own pass.
	resumes?: ListResume[];
}

/** Where an unfinished read of a list goes on: the next unread page and the rules it ran under. */
export interface ListResume {
	cursor: string;
	// 'first': a first read (sends up to the limit, no stop at known posts). 'sync': a later sync (stops at 3 known in a row).
	mode: 'first' | 'sync';
	// Runs in a row in which fetching this page failed while the same list's newest page worked.
	// At LIST_RESUME_MAX_FAILS the entry is dropped (a dead cursor must not block the network).
	fails?: number;
}

/** A post sent by a run that did not finish: which list sent it and under which rules. */
export interface UnfinishedSend {
	id: string;
	list: string;
	mode: 'first' | 'sync';
	// A first read of this list met the post, but another list sent it: it counts as known for the
	// next sync of this list, and not toward the first read's limit.
	seen?: boolean;
}

export interface SyncStore {
	get(key: string): Promise<any>;
	set(key: string, value: any): Promise<void>;
}

export interface SyncState {
	enabled: boolean;
	// Where "Load older" continues (Substack nextCursor, Instagram next_max_id).
	olderCursor: string | null;
	olderExhausted: boolean;
	// Ids of posts already sent to LazyReader.
	knownIds: string[];
	// Discovered but not yet sent (survives a stopped run).
	pending: SyncPost[];
	// id -> failed attempts. At 3 the post is given up on.
	failed: Record<string, number>;
	lastSuccess: number | null;
	lastRunAt: number | null;
	lastAttemptAt: number | null;
	// Instagram only (READ-181): the last attempt came from the shared schedule,
	// whose one-hour floor then stands in for Instagram's own gate.
	lastAttemptScheduled?: boolean;
	// YouTube only (READ-38): which lists to read and where "Load older" continues.
	youtube?: YoutubeConfig;
	// Medium only (READ-36): per own list, how many items Load older has seen and
	// whether the whole list is in. Medium has no single cursor.
	lists?: Record<string, { seen: number; exhausted: boolean; stalls?: number }>;
	// READ-581: one cursor per list for the networks run by sync-list.ts.
	cursors?: Record<string, ListCursor>;
	// READ-581: posts sent since the last sync that finished, with the list and the rules ('first'
	// or 'sync') that sent them. A run that failed part-way leaves them here. The next run skips a
	// post sent by a 'sync' pass or by another list without counting it as "already saved" toward its
	// stop at 3 known in a row, so the posts after it are still read. A post a 'first' pass of the
	// same list sent does count: a first read is capped, and a sync that walked past it would
	// import the whole list. Cleared by a finished sync (not by Load older).
	unfinished?: UnfinishedSend[];
	// READ-632: the newest posts were sent once more with their pictures; the ids sent while that is not finished.
	picturesResent?: boolean;
	picturesResentIds?: string[];
	// READ-581: per-network switches (X: likes, threads).
	options?: Record<string, boolean>;
	// 'signed-out' is a state, not an error: the settings page words it softly.
	lastError: string | null;
	signedOut: boolean;
	lastResult: string | null;
	// For Settings (sync-schedule.ts, isRunning). Holds nothing back: a run that died leaves it on.
	running: boolean;
}

export interface YoutubeCursor {
	// Continuation token for the next unread page of this list.
	older: string | null;
	exhausted: boolean;
	// The list has had its first read (a list added later gets its own first run).
	started: boolean;
}

export interface YoutubeConfig {
	watchLater: boolean;
	// Playlist id (PL...), null when none is chosen.
	playlistId: string | null;
	playlistTitle: string;
	includeShorts: boolean;
	cursors: { wl: YoutubeCursor; pl: YoutubeCursor };
	// Set when YouTube refused transcripts in the last run (links only after that).
	transcriptsBlockedAt: number | null;
	// A plain note for the status line, e.g. "only the first 100 were read".
	note: string | null;
}

export interface SyncPost {
	id: string;
	url: string;
	title: string;
	siteName: string;
	// READ-581: text the list itself carries (a tweet, a Reddit post), sent with the link.
	text?: string;
	// READ-581: folder or collection names, sent as tags.
	tags?: string[];
	// READ-632: the post's own pictures; the server reads the words on them.
	images?: string[];
	// READ-632: sent again for its pictures; the server creates nothing for it.
	resend?: boolean;
}

export const MAX_ATTEMPTS = 3;
export const MAX_KNOWN_IDS = 5000;

export const emptyState = (): SyncState => ({
	enabled: false,
	olderCursor: null,
	olderExhausted: false,
	knownIds: [],
	pending: [],
	failed: {},
	lastSuccess: null,
	lastRunAt: null,
	lastAttemptAt: null,
	lastError: null,
	signedOut: false,
	lastResult: null,
	running: false,
});

export const stateKey = (service: SyncService) => `sync:${service}`;

export async function loadState(store: SyncStore, service: SyncService): Promise<SyncState> {
	const saved = await store.get(stateKey(service));
	return { ...emptyState(), ...(saved && typeof saved === 'object' ? saved : {}) };
}

export async function saveState(store: SyncStore, service: SyncService, state: SyncState): Promise<void> {
	if (state.knownIds.length > MAX_KNOWN_IDS) state.knownIds = state.knownIds.slice(-MAX_KNOWN_IDS);
	await store.set(stateKey(service), state);
}

export interface SendResult {
	ok: boolean;
	status?: number;
	error?: string;
}

// READ-600: html is the post's page, sent beside the text it was read from (Substack and Medium only).
export type SendFn = (post: SyncPost, text: string | undefined, html?: string) => Promise<SendResult>;

/** Waits before the 1st and 2nd retry of a send that got a gateway or network error. */
export const SEND_RETRY_DELAYS_MS = [3000, 10000];

/** A transient failure worth retrying: no answer at all, or a 5xx (520 to 524 are gateway pages). */
export const isTransientSend = (r: SendResult) => !r.ok && (r.status === undefined || (r.status >= 500 && r.status <= 599));

/**
 * deps.send, retried twice (3 s, then 10 s) on a network error or a 5xx. Safe
 * because capture dedupes by URL. Any other answer, 401 and 4xx included, comes
 * back at once for the caller's own rules. READ-600: the retries leave the page HTML out.
 */
export async function sendWithRetry(deps: SyncDeps, post: SyncPost, text: string | undefined, html?: string): Promise<SendResult> {
	let res = await deps.send(post, text, html);
	for (const wait of SEND_RETRY_DELAYS_MS) {
		if (!isTransientSend(res)) return res;
		await deps.sleep(wait);
		res = await deps.send(post, text);
	}
	return res;
}

export interface SyncDeps {
	store: SyncStore;
	fetchFn: typeof fetch;
	send: SendFn;
	sleep: (ms: number) => Promise<void>;
	now: () => number;
	random?: () => number;
	// READ-345: true when the signed-in Lazy Reader user is an admin (profiles.role).
	// Absent means not admin. Only an admin's own press skips Instagram's hour gate.
	isAdmin?: () => Promise<boolean>;
	// READ-581: one cookie of a site, read in the worker through the optional `cookies`
	// permission (X ct0 and twid, LinkedIn JSESSIONID: the sites' own csrf values). The
	// value goes back only to that site, in a header; never stored, logged or sent to
	// Lazy Reader. Absent or null means the cookie could not be read.
	cookie?: (url: string, name: string) => Promise<string | null>;
	// READ-581: one request sent from inside a page of the site itself (page-fetch.ts). Threads'
	// paging call is not answered when it comes from the worker. Absent: the sync uses fetchFn.
	pageFetch?: (pageUrl: string, url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; text: string }>;
	// READ-581: the text of one element (by id) of a loaded page of the site, null when absent
	// (page-fetch.ts). TikTok's signed-in account is only in a page it rendered. Absent: fetchFn.
	pageRead?: (pageUrl: string, elementId: string) => Promise<string | null>;
}

export const countWords = (s: string) => (s.trim() ? s.trim().split(/\s+/).length : 0);

const ENTITIES: Record<string, string> = {
	amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '...', mdash: '-', ndash: '-',
	rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"',
};

function decodeEntities(s: string): string {
	return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
		if (e[0] === '#') {
			const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
			return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
		}
		return ENTITIES[e.toLowerCase()] ?? m;
	});
}

/**
 * Plain text with paragraph breaks from a post's HTML. The service worker has
 * no DOM, so this is a small tag stripper, not defuddle (assumed good enough
 * for Substack's body_html; the live probe confirms).
 */
export function htmlToText(html: string): string {
	let s = html
		.replace(/<(script|style|figure|svg|iframe)[\s\S]*?<\/\1>/gi, '')
		.replace(/<(ul|ol)[^>]*>/gi, '\n')
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<h([1-6])[^>]*>/gi, (_m, n: string) => `\n\n${'#'.repeat(Math.min(Number(n), 6))} `)
		.replace(/<li[^>]*>/gi, '- ')
		.replace(/<\/li>/gi, '\n')
		.replace(/<\/(p|div|h[1-6]|ul|ol|blockquote|tr)>/gi, '\n\n')
		.replace(/<[^>]+>/g, '');
	s = decodeEntities(s).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
	return s.trim();
}

/** True when a page body is a sign-in wall instead of the post. */
export function looksLikeLoginPage(text: string): boolean {
	const head = text.slice(0, 600).toLowerCase();
	return /(sign in|log in|login) to (continue|read|substack|instagram)|create (an )?account to continue/.test(head);
}

export const jitter = (deps: SyncDeps, min: number, max: number) =>
	min + Math.floor((deps.random ? deps.random() : Math.random()) * (max - min + 1));
