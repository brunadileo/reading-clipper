// READ-581: one runner for the networks whose saves are plain newest-first
// lists (Reddit, X, Threads, LinkedIn, TikTok). A network file supplies only
// how to find its lists and how to read one page; the rules here (first run,
// stop at known posts, Load older, send per page) are the same for all of them.
// Pure TypeScript with injected storage, fetch and timers.
import { loadState, saveState, sendWithRetry, type ListCursor, type ListResume, type SyncDeps, type SyncPost, type SyncService } from './sync-core';

export const LIST_FIRST_RUN_POSTS = 100;
export const LIST_PAGE_DELAY_MS = 2500;
export const LIST_SEND_GAP_MS = 1000;
export const LIST_STOP_AFTER_KNOWN = 3;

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
	pageDelayMs?: number;
}

export type ListRunKind = 'sync' | 'older';

export interface ListRunResult {
	sent: number;
	stopped: ListStopReason | null;
	message: string | null;
}

const newCursor = (): ListCursor => ({ older: null, exhausted: false, started: false });

/** Maps a list call's HTTP status to a stop; 2xx passes. */
export function checkListStatus(status: number, name: string): void {
	if (status === 401 || status === 403) throw new SyncStop('signed-out', `Sign in to ${name} in this browser`);
	if (status === 429) throw new SyncStop('rate-limited', `${name} asked us to slow down. Try again later.`);
	if (status < 200 || status > 299) throw new SyncStop('error', `${name} answered ${status}`);
}

/** One run over every list of a network. Never throws; the outcome goes to state and the result. */
export async function runListSync(deps: SyncDeps, source: ListSource, kind: ListRunKind): Promise<ListRunResult> {
	const out: ListRunResult = { sent: 0, stopped: null, message: null };
	const service = source.service;
	const state = await loadState(deps.store, service);
	if (!state.enabled) return out;
	// A press comes after the sequence lock, so a stored running flag is a dead run.
	state.running = true;
	state.lastAttemptAt = deps.now();
	await saveState(deps.store, service, state);

	const limit = source.firstRunPosts ?? LIST_FIRST_RUN_POSTS;
	const pageDelay = source.pageDelayMs ?? LIST_PAGE_DELAY_MS;
	// Known before this run started: only these count toward "3 known in a row".
	const knownBefore = new Set(state.knownIds);
	const sentNow = new Set<string>();
	let firstFetch = true;
	let firstSend = true;
	let ranKeys: string[] | null = null;

	interface Pass { cursor: string | null; firstRun: boolean; isOlder: boolean }
	const asResume = (p: Pass): ListResume | null => (p.cursor !== null && !p.isOlder ? { cursor: p.cursor, mode: p.firstRun ? 'first' : 'sync' } : null);

	const readList = async (list: SyncList): Promise<void> => {
		const cursors = (state.cursors ??= {});
		const cur = (cursors[list.key] ??= newCursor());
		const firstRun = !cur.started;
		const isOlder = kind === 'older' && !firstRun;
		if (isOlder && cur.exhausted) return;
		const passes: Pass[] = [{ cursor: isOlder ? cur.older : null, firstRun, isOlder }];
		// A later sync also goes on from every read an earlier run left unfinished: the
		// "3 known in a row" stop of the pass above would never reach the posts past that break.
		if (!firstRun && !isOlder) for (const r of cur.resumes ?? []) passes.push({ cursor: r.cursor, firstRun: r.mode === 'first', isOlder: false });
		for (let i = 0; i < passes.length; i++) {
			const owed = passes.slice(i + 1).map(asResume).filter((r): r is ListResume => r !== null);
			await readPass(list, cur, passes[i], owed);
		}
		if (!isOlder) delete cur.resumes;
	};

	const readPass = async (list: SyncList, cur: ListCursor, pass: Pass, owed: ListResume[]): Promise<void> => {
		const { firstRun, isOlder } = pass;
		let cursor: string | null = pass.cursor;
		// What is left to read if this pass dies now: its own next page (once it has one) and the passes after it.
		const setResumes = (own: ListResume | null): boolean => {
			const next = [...(own ? [own] : []), ...owed];
			const changed = JSON.stringify(next) !== JSON.stringify(cur.resumes ?? []);
			if (next.length) cur.resumes = next;
			else delete cur.resumes;
			return changed;
		};
		if (!isOlder) setResumes(asResume(pass));
		let taken = 0;
		let looked = 0;
		let knownRun = 0;
		for (;;) {
			if (!firstFetch) await deps.sleep(pageDelay);
			firstFetch = false;
			const page = await list.fetchPage(cursor);
			let stop = false;
			let capped = false;
			let used = 0;
			for (const found of page.posts) {
				used++;
				if (sentNow.has(found.id)) continue;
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
				if (!sent.ok) throw new SyncStop('error', sent.error || `Lazy Reader answered ${sent.status ?? 'nothing'}`);
				out.sent++;
				taken++;
				sentNow.add(post.id);
				state.knownIds.push(post.id);
				looked++;
				// The limit is for a first run and for Load older. A later sync sends every
				// new post it finds: stopping early would leave a gap no run reads again.
				if ((firstRun && looked >= limit) || (isOlder && taken >= limit)) { capped = true; break; }
			}
			// A pass that goes on to another page owes it if the next fetch fails; one that ends owes nothing.
			const more = !stop && !capped && page.next !== null;
			const owes = !isOlder && setResumes(more ? { cursor: page.next as string, mode: firstRun ? 'first' : 'sync' } : null);
			if (taken || owes) await saveState(deps.store, service, state);
			// Stopped inside a page at the limit: Load older reads this page again
			// and the known ids skip what was sent.
			const midPage = capped && used < page.posts.length;
			if (!midPage) cursor = page.next;
			if (isOlder || firstRun) {
				cur.older = cursor;
				cur.exhausted = !midPage && page.next === null;
			}
			// Started once one page is in: if a later page fails, the next sync is a
			// normal one and Load older goes on from the stored place.
			cur.started = true;
			if (stop || capped || page.next === null) break;
		}
	};

	try {
		const lists = await source.lists(deps);
		ranKeys = lists.map((l) => l.key);
		for (const list of lists) await readList(list);
		state.lastSuccess = deps.now();
		state.lastError = null;
		state.signedOut = false;
	} catch (e) {
		const stop = e instanceof SyncStop ? e : new SyncStop('error', e instanceof Error ? e.message : String(e));
		out.stopped = stop.reason;
		out.message = stop.message;
		if (stop.reason === 'signed-out') { state.signedOut = true; state.lastError = null; }
		else state.lastError = stop.message;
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
