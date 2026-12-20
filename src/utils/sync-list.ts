// READ-581: one runner for the networks whose saves are plain newest-first
// lists (Reddit, X, Threads, LinkedIn, TikTok). A network file supplies only
// how to find its lists and how to read one page; the rules here (first run,
// stop at known posts, Load older, send per page) are the same for all of them.
// Pure TypeScript with injected storage, fetch and timers.
import { loadState, saveState, sendWithRetry, MAX_ATTEMPTS, MAX_KNOWN_IDS, type ListCursor, type ListResume, type SyncDeps, type SyncPost, type SyncService, type UnfinishedSend } from './sync-core';

export const LIST_FIRST_RUN_POSTS = 100;
export const LIST_PAGE_DELAY_MS = 2500;
export const LIST_SEND_GAP_MS = 1000;
export const LIST_STOP_AFTER_KNOWN = 3;
// READ-632: how many of the newest saved posts are looked at when they are sent once more for their pictures.
export const LIST_RESEND_POSTS = 30;
const LIST_RESEND_MAX_PAGES = 10;
// An owed page that fails this many runs in a row, while the list's newest page works, is given up.
export const LIST_RESUME_MAX_FAILS = 3;

export type ListStopReason = 'signed-out' | 'rate-limited' | 'token' | 'error';

/** Thrown by a network file to end the run with a reason the settings row can show. */
export class SyncStop extends Error {
	constructor(public reason: ListStopReason, message: string) {
		super(message);
	}
}

export interface ListPage {
	posts: SyncPost[];
	// Cursor of the next (older) page, null at the end of the list.
	next: string | null;
}

export interface SyncList {
	// Stable key for this list's cursor ("bookmarks", "likes", "folder:123").
	key: string;
	fetchPage(cursor: string | null): Promise<ListPage>;
}

export interface ListSource {
	service: SyncService;
	// The lists to read, in order. A post is sent once: put the lists that carry
	// a tag (a folder, a collection) before the list that holds everything.
	lists(deps: SyncDeps): Promise<SyncList[]>;
	// Last step before a post is sent (X: the rest of its thread). A failure
	// here must not lose the post: return it unchanged instead of throwing.
	finishPost?(deps: SyncDeps, post: SyncPost): Promise<SyncPost>;
	firstRunPosts?: number;
	// READ-632: posts saved before pictures were sent go once more, one time per network.
	resendPictures?: boolean;
	// Called before that resend, which is not part of what the run reports.
	beforeResend?(): void;
	pageDelayMs?: number;
}

export type ListRunKind = 'sync' | 'older';

export interface ListRunResult {
	sent: number;
	stopped: ListStopReason | null;
	message: string | null;
}

const newCursor = (): ListCursor => ({ older: null, exhausted: false, started: false });

const asStop = (e: unknown): SyncStop => (e instanceof SyncStop ? e : new SyncStop('error', e instanceof Error ? e.message : String(e)));

/** Maps a list call's HTTP status to a stop; 2xx passes. */
export function checkListStatus(status: number, name: string): void {
	if (status === 401 || status === 403) throw new SyncStop('signed-out', `Sign in to ${name} in this browser`);
	if (status === 429) throw new SyncStop('rate-limited', `${name} asked us to slow down. Try again later.`);
	if (status < 200 || status > 299) throw new SyncStop('error', `${name} answered ${status}`);
}

/** One reading of a list from a start page: the newest page, Load older, or a page an earlier run still owes. */
interface Pass {
	cursor: string | null;
	firstRun: boolean;
	isOlder: boolean;
	fails: number;
}

interface PassResult {
	error: SyncStop | null;
	// What this pass still owes after a failure (null when it finished or was given up).
	own: ListResume | null;
	// At least one page of this pass was read: a failure after that is not "the list does not answer".
	progressed: boolean;
}

/** One entry per cursor: a first read wins over a sync (it reads further), and the failures are the highest count. */
function mergeResumes(entries: ListResume[]): ListResume[] {
	const byCursor = new Map<string, ListResume>();
	for (const e of entries) {
		const seen = byCursor.get(e.cursor);
		if (!seen) { byCursor.set(e.cursor, { ...e }); continue; }
		if (e.mode === 'first') seen.mode = 'first';
		const fails = Math.max(seen.fails ?? 0, e.fails ?? 0);
		if (fails) seen.fails = fails;
	}
	return [...byCursor.values()];
}

const asResume = (p: Pass): ListResume | null =>
	p.cursor !== null && !p.isOlder ? { cursor: p.cursor, mode: p.firstRun ? 'first' : 'sync', ...(p.fails ? { fails: p.fails } : {}) } : null;

/** One run over every list of a network. Never throws; the outcome goes to state and the result. */
export async function runListSync(deps: SyncDeps, source: ListSource, kind: ListRunKind): Promise<ListRunResult> {
	const out: ListRunResult = { sent: 0, stopped: null, message: null };
	const service = source.service;
	const state = await loadState(deps.store, service);
	if (!state.enabled) return out;
	state.running = true;
	state.lastAttemptAt = deps.now();
	await saveState(deps.store, service, state);

	const limit = source.firstRunPosts ?? LIST_FIRST_RUN_POSTS;
	const pageDelay = source.pageDelayMs ?? LIST_PAGE_DELAY_MS;
	// Known before this run started: only these count toward "3 known in a row".
	const knownBefore = new Set(state.knownIds);
	// Sent by an earlier run that did not finish. They are in knownIds, but they are not "already
	// saved before": skipping them without counting keeps the stop at 3 known from hiding the
	// posts after them. Posts sent in this run are skipped the same way.
	const carriedAll = new Set<string>();
	// Sent by a 'first' pass of the list with that key: these still count as known inside the same list.
	const carriedFirst = new Set<string>();
	const firstCarriedOf = new Map<string, number>();
	for (const u of (state.unfinished ?? []) as Array<UnfinishedSend | string>) {
		const entry: UnfinishedSend = typeof u === 'string' ? { id: u, list: '', mode: 'sync' } : u;
		carriedAll.add(entry.id);
		if (entry.mode === 'first') {
			carriedFirst.add(`${entry.list}\u0000${entry.id}`);
			// A 'seen' entry is a post this list met but another list sent: it counts as known, not as sent by this read.
			if (!entry.seen) firstCarriedOf.set(entry.list, (firstCarriedOf.get(entry.list) ?? 0) + 1);
		}
	}
	// 'list\0id' of the posts this run already recorded for a list (sent by it, or seen and sent elsewhere).
	const recordedNow = new Set<string>();
	const sentNow = new Set<string>();
	let firstFetch = true;
	let firstSend = true;
	let ranKeys: string[] | null = null;
	let ranLists: SyncList[] = [];

	/** Reads one list: its own pass, then every page an earlier run still owes. Returns the first plain error; a stop that ends the run throws. */
	const readList = async (list: SyncList): Promise<SyncStop | null> => {
		const cursors = (state.cursors ??= {});
		const cur = (cursors[list.key] ??= newCursor());
		const firstRun = !cur.started;
		const isOlder = kind === 'older' && !firstRun;
		if (isOlder && cur.exhausted) return null;
		const passes: Pass[] = [{ cursor: isOlder ? cur.older : null, firstRun, isOlder, fails: 0 }];
		// A later sync also goes on from every read an earlier run left unfinished: the
		// "3 known in a row" stop of the pass above would never reach the posts past that break.
		if (!firstRun && !isOlder) for (const r of cur.resumes ?? []) passes.push({ cursor: r.cursor, firstRun: r.mode === 'first', isOlder: false, fails: r.fails ?? 0 });
		const kept: ListResume[] = [];
		// Pages fetched in this run, so an owed page an earlier pass already read (and sent) is not read again.
		const fetched = new Set<string>();
		// Failures so far, by cursor: whichever pass meets a dead page counts against the same entry.
		const priorFails = new Map<string, number>((cur.resumes ?? []).map((r) => [r.cursor, r.fails ?? 0]));
		// Owed first reads: a pass that reaches one of these pages takes over the Load older place from there.
		const firstOwed = new Set<string>((cur.resumes ?? []).filter((r) => r.mode === 'first').map((r) => r.cursor));
		let error: SyncStop | null = null;
		for (let i = 0; i < passes.length; i++) {
			if (i > 0 && passes[i].cursor !== null && fetched.has(passes[i].cursor as string)) continue;
			const owed = passes.slice(i + 1).map(asResume).filter((r): r is ListResume => r !== null);
			const result = await readPass(list, cur, passes[i], { kept, owed, fetched, priorFails, firstOwed });
			if (!result.error) continue;
			error ??= result.error;
			if (result.own) kept.push(result.own);
			// The list's newest page did not answer at all: the network is the problem, not the owed pages. Leave them as they are.
			if (i === 0 && !result.progressed) { kept.push(...owed); break; }
		}
		if (!isOlder) {
			const merged = mergeResumes(kept);
			if (merged.length) cur.resumes = merged;
			else delete cur.resumes;
		}
		return error;
	};

	interface PassContext {
		kept: ListResume[];
		owed: ListResume[];
		fetched: Set<string>;
		priorFails: Map<string, number>;
		firstOwed: Set<string>;
	}

	const readPass = async (list: SyncList, cur: ListCursor, pass: Pass, ctx: PassContext): Promise<PassResult> => {
		const { kept, owed, fetched, priorFails, firstOwed } = ctx;
		const { firstRun, isOlder } = pass;
		let cursor: string | null = pass.cursor;
		let own: ListResume | null = asResume(pass);
		let progressed = false;
		// What is left to read if this pass dies now: the entries of earlier passes that failed, its own next page, the passes after it.
		const store = (): boolean => {
			const next = mergeResumes([...kept, ...(own ? [own] : []), ...owed]);
			const changed = JSON.stringify(next) !== JSON.stringify(cur.resumes ?? []);
			if (next.length) cur.resumes = next;
			else delete cur.resumes;
			return changed;
		};
		if (!isOlder) store();
		// A first read and Load older move the stored Load older place. An owed first read does so only
		// while nobody else has: Load older may have gone past it, or the list may be at its end already.
		let movesOlder = isOlder || (firstRun && (pass.cursor === null || (!cur.exhausted && cur.older === pass.cursor)));
		let taken = 0;
		// A first read counts what an earlier first pass of this list sent before it failed: the limit is for the whole read.
		let looked = firstRun ? firstCarriedOf.get(list.key) ?? 0 : 0;
		let knownRun = 0;
		let inFetch = false;
		try {
			for (;;) {
				if (!firstFetch) await deps.sleep(pageDelay);
				firstFetch = false;
				// A newest-page pass that reaches the page an owed first read stopped at carries that read on: it reads the same pages.
				if (!movesOlder && !isOlder && cursor !== null && firstOwed.has(cursor) && !cur.exhausted && cur.older === cursor) movesOlder = true;
				inFetch = true;
				const page = await list.fetchPage(cursor);
				inFetch = false;
				if (cursor !== null) fetched.add(cursor);
				progressed = true;
				let stop = false;
				let capped = false;
				let used = 0;
				for (const found of page.posts) {
					used++;
					// A first read that meets a post another list sent (a folder holds the newest posts) must
					// remember it: the next sync counts it as known and stops there instead of walking the whole list.
					const ownKey = `${list.key}\u0000${found.id}`;
					if (firstRun && (sentNow.has(found.id) || carriedAll.has(found.id)) && !carriedFirst.has(ownKey) && !recordedNow.has(ownKey)) {
						recordedNow.add(ownKey);
						(state.unfinished ??= []).push({ id: found.id, list: list.key, mode: 'first', seen: true });
					}
					if (sentNow.has(found.id)) continue;
					// Sent by an earlier unfinished run: skipped without counting, except what a first pass of this
					// same list sent, which a later sync counts as known (so it stops at 3 of them).
					if (carriedAll.has(found.id) && (firstRun || isOlder || !carriedFirst.has(`${list.key}\u0000${found.id}`))) continue;
					// Refused MAX_ATTEMPTS times: given up on, like Substack's failed posts.
					if ((state.failed[found.id] ?? 0) >= MAX_ATTEMPTS) continue;
					if (knownBefore.has(found.id)) {
						knownRun++;
						// Newest first: three already-saved posts in a row mean the rest is old.
						if (!isOlder && !firstRun && knownRun >= LIST_STOP_AFTER_KNOWN) { stop = true; break; }
						// A list first read after its posts came in through another list (a new
						// folder, likes switched on later): the limit counts posts looked at,
						// so the run does not walk the whole list to send nothing.
						if (firstRun && ++looked >= limit) { capped = true; break; }
						continue;
					}
					knownRun = 0;
					if (!firstSend) await deps.sleep(LIST_SEND_GAP_MS);
					firstSend = false;
					const post = source.finishPost ? await source.finishPost(deps, found) : found;
					const sent = await sendWithRetry(deps, post, post.text);
					if (sent.status === 401) throw new SyncStop('token', 'Lazy Reader did not accept the token. Copy it again from Lazy Reader, Settings.');
					if (sent.status === 429) throw new SyncStop('rate-limited', sent.error || 'Lazy Reader asked us to slow down. Try again later.');
					if (!sent.ok) {
						// Lazy Reader refused this post itself (400, 413, 422; not a token, a rate limit, a 5xx, a 404/405
						// from a wrong address or no answer): count it. One bad post stops the run MAX_ATTEMPTS times, then is skipped.
						if (sent.status === 400 || sent.status === 413 || sent.status === 422) state.failed[post.id] = (state.failed[post.id] ?? 0) + 1;
						throw new SyncStop('error', sent.error || `Lazy Reader answered ${sent.status ?? 'nothing'}`);
					}
					delete state.failed[post.id];
					out.sent++;
					taken++;
					sentNow.add(post.id);
					state.knownIds.push(post.id);
					(state.unfinished ??= []).push({ id: post.id, list: list.key, mode: firstRun ? 'first' : 'sync' });
					recordedNow.add(`${list.key}\u0000${post.id}`);
					// Now, not after the page: a run can be stopped between any two posts.
					await saveState(deps.store, service, state);
					looked++;
					// The limit is for a first run and for Load older. A later sync sends every
					// new post it finds: stopping early would leave a gap no run reads again.
					if ((firstRun && looked >= limit) || (isOlder && taken >= limit)) { capped = true; break; }
				}
				// A pass that goes on to another page owes it if the next fetch fails; one that ends owes nothing.
				const more = !stop && !capped && page.next !== null;
				own = !isOlder && more ? { cursor: page.next as string, mode: firstRun ? 'first' : 'sync' } : null;
				const owes = !isOlder && store();
				if (owes) await saveState(deps.store, service, state);
				// Stopped inside a page at the limit: Load older reads this page again
				// and the known ids skip what was sent.
				const midPage = capped && used < page.posts.length;
				if (!midPage) cursor = page.next;
				if (movesOlder) {
					cur.older = cursor;
					cur.exhausted = !midPage && page.next === null;
				}
				// Started once one page is in: if a later page fails, the next sync is a
				// normal one and Load older goes on from the stored place.
				cur.started = true;
				if (stop || capped || page.next === null) break;
			}
			return { error: null, own: null, progressed };
		} catch (e) {
			const stop = asStop(e);
			// A page that cannot be fetched may be a dead cursor: count it against that page (whichever pass met it), and give it up after a few runs.
			if (stop.reason === 'error' && inFetch && own) {
				const fails = (priorFails.get(own.cursor) ?? 0) + 1;
				own = fails >= LIST_RESUME_MAX_FAILS ? null : { ...own, fails };
			}
			if (!isOlder) store();
			// Signed out, slowed down or a refused token would hit every list: the run ends here.
			if (stop.reason !== 'error') throw stop;
			return { error: stop, own, progressed };
		}
	};

	try {
		const lists = await source.lists(deps);
		ranKeys = lists.map((l) => l.key);
		ranLists = lists;
		let firstError: SyncStop | null = null;
		// One list failing must not keep the others from running.
		for (const list of lists) {
			const error = await readList(list);
			firstError ??= error;
		}
		if (firstError) throw firstError;
		state.lastSuccess = deps.now();
		state.lastError = null;
		state.signedOut = false;
		// A finished sync: what it sent is known for good. Load older reads other pages and leaves the list as it was.
		if (kind === 'sync') delete state.unfinished;
	} catch (e) {
		const stop = asStop(e);
		out.stopped = stop.reason;
		out.message = stop.message;
		if (stop.reason === 'signed-out') { state.signedOut = true; state.lastError = null; }
		else state.lastError = stop.message;
	}
	if (state.unfinished && state.unfinished.length > MAX_KNOWN_IDS) state.unfinished = state.unfinished.slice(-MAX_KNOWN_IDS);
	/**
	 * READ-632: once per network, the newest known posts that have pictures go to Lazy Reader again, which adds them
	 * to the saved post. A failure leaves the rest for the next sync and does not fail this one.
	 */
	const resend = async (lists: SyncList[]): Promise<void> => {
		if (!knownBefore.size) { state.picturesResent = true; return; }
		const done = new Set(state.picturesResentIds ?? []);
		const looked = new Set<string>();
		// A folder holds only part of what is saved, and can be old: the whole lists are read first.
		const inOrder = [...lists].sort((a, b) => Number(a.key.startsWith('folder:')) - Number(b.key.startsWith('folder:')));
		for (const list of inOrder) {
			let cursor: string | null = null;
			for (let pages = 0; pages < LIST_RESEND_MAX_PAGES && looked.size < LIST_RESEND_POSTS; pages++) {
				await deps.sleep(pageDelay);
				const page: ListPage = await list.fetchPage(cursor);
				for (const found of page.posts) {
					if (looked.size >= LIST_RESEND_POSTS) break;
					if (!knownBefore.has(found.id) || looked.has(found.id)) continue;
					looked.add(found.id);
					if (done.has(found.id)) continue;
					const post = source.finishPost ? await source.finishPost(deps, found) : found;
					if (!post.images?.length) continue;
					await deps.sleep(LIST_SEND_GAP_MS);
					const sent = await sendWithRetry(deps, { ...post, resend: true }, post.text);
					// Refused for this post itself: it would be refused again.
					if (!sent.ok && sent.status !== 400 && sent.status !== 413 && sent.status !== 422) return;
					done.add(post.id);
					state.picturesResentIds = [...done];
					await saveState(deps.store, service, state);
				}
				cursor = page.next;
				if (cursor === null) break;
			}
		}
		state.picturesResent = true;
		delete state.picturesResentIds;
	};
	if (source.resendPictures && kind === 'sync' && !out.stopped && !state.picturesResent) {
		try {
			source.beforeResend?.();
			await resend(ranLists);
		} catch {
			// The next sync goes on from the ids already sent.
		}
	}
	state.running = false;
	state.lastRunAt = deps.now();
	state.lastResult = `${out.sent} saved`;
	// Load older has nothing left only when every started list is at its end.
	// Only this run's lists count: a folder that is gone or likes switched off must not keep the button alive.
	const all = Object.entries(state.cursors ?? {}).filter(([k]) => !ranKeys || ranKeys.includes(k)).map(([, c]) => c);
	state.olderExhausted = all.length > 0 && all.every((c) => c.started && c.exhausted);
	await saveState(deps.store, service, state);
	return out;
}

/** A title from a post's first line, cut on whole characters (READ-451). */
export function titleFrom(text: string, fallback: string, max = 120): string {
	const line = Array.from(String(text ?? '').trim().split('\n')[0]).slice(0, max).join('').trim();
	return line || fallback;
}
