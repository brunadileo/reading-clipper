// READ-39: bring the user's Instagram Saved posts into LazyReader from inside
// their own signed-in browser. Runs on the shared clipper schedule (READ-181
// choice 26), on Sync now, and on Load older. The login
// cookie stays in the browser; only post links go to LazyReader.
//
// ASSUMED SHAPES (from reading-wiki/scripts/instagram_saved_list.py, not yet
// probed live; see the live-probe list in the plan Run log):
//   GET https://www.instagram.com/api/v1/feed/saved/posts/?max_id=<c>
//     headers X-IG-App-ID, X-CSRFToken, X-Requested-With
//     -> { items: [{ media: { code, caption: { text }, user: { username } } }],
//          next_max_id, more_available }
//   GET https://www.instagram.com/accounts/edit/ (HTML) contains
//     "username":"<name>" and "csrf_token":"<token>" when signed in.
import { loadState, saveState, sendWithRetry, type SyncDeps, type SyncPost } from './sync-core';

export const IG_LIST_URL = 'https://www.instagram.com/api/v1/feed/saved/posts/';
export const IG_ACCOUNT_URL = 'https://www.instagram.com/accounts/edit/';
export const IG_APP_ID = '936619743392459';
export const IG_FIRST_RUN_POSTS = 100;
// READ-341: a list with no known post (account switch, wiped history, a burst
// of saves) sends this many of its newest posts; Load older brings the rest.
export const IG_NEW_LIST_POSTS = 20;
export const IG_PAGE_DELAY_MS = 3000;
export const IG_SEND_GAP_MS = 1000;
export const IG_STOP_AFTER_KNOWN = 3;
export const IG_MIN_INTERVAL_MS = 60 * 60 * 1000;
export const IG_CREDIT_WARNING_OVER = 20;
// Instagram's saved posts are one list.
const IG_SAVED_LIST = 'saved';

// 'scheduled': a run from the shared clipper schedule, whose own floor is one
// hour between runs, so Instagram's per-service gate is not applied twice.
// 'sync' and 'older' are presses; for an admin they skip the hour gate (READ-345).
export type InstagramRunKind = 'sync' | 'older' | 'scheduled';

export interface InstagramRunResult {
	sent: number;
	username: string | null;
	stopped: 'signed-out' | 'rate-limited' | 'too-soon' | 'token' | 'error' | null;
	message: string | null;
}

export interface IgListPage {
	posts: SyncPost[];
	nextMaxId: string | null;
}

// READ-581, saved collections. PROBED LIVE 2026-12-10: every item of the saved
// feed carries media.saved_collection_ids (strings), so no extra list call is
// needed to know which collection a post sits in. The names are not in that
// feed. ASSUMED, not probed (the page cannot call it, the worker can try):
//   GET https://i.instagram.com/api/v1/collections/list/
//     -> { items: [{ collection_id, collection_name }] }
// www.instagram.com answers 404 on that path. When the names cannot be read the
// posts come in as before, without the tag.
export const IG_COLLECTIONS_URL = 'https://i.instagram.com/api/v1/collections/list/';

/** Pure: collection id -> name from a collections-list response. Unnamed and auto collections are left out. */
export function parseCollectionNames(json: any): Record<string, string> {
	const names: Record<string, string> = {};
	for (const it of Array.isArray(json?.items) ? json.items : []) {
		const id = it?.collection_id;
		const name = typeof it?.collection_name === 'string' ? it.collection_name.trim() : '';
		if ((typeof id === 'string' || typeof id === 'number') && /^\d+$/.test(String(id)) && name) names[String(id)] = name;
	}
	return names;
}

/** The user's collection names, or {} when Instagram does not give them. Never throws. */
export async function fetchCollectionNames(deps: SyncDeps, headers: Record<string, string>): Promise<Record<string, string>> {
	try {
		const res = await deps.fetchFn(IG_COLLECTIONS_URL, { credentials: 'include', headers });
		return res.ok ? parseCollectionNames(await res.json()) : {};
	} catch {
		return {};
	}
}

/** Pure: one saved-posts response to posts (permalink built from the shortcode). `names` turns a post's collections into tags. */
export function parseSavedPosts(json: any, names: Record<string, string> = {}): IgListPage {
	const items = Array.isArray(json?.items) ? json.items : [];
	const posts: SyncPost[] = [];
	for (const it of items) {
		const media = it?.media ?? it;
		const code = media?.code;
		if (typeof code !== 'string' || !/^[A-Za-z0-9_-]+$/.test(code)) continue;
		// READ-451: cut on whole characters; .slice(0, 120) could split an emoji and the server refused the title.
		const caption = Array.from(String(media?.caption?.text ?? '').trim().split('\n')[0]).slice(0, 120).join('');
		const user = String(media?.user?.username ?? '');
		const ids: unknown[] = Array.isArray(media?.saved_collection_ids) ? media.saved_collection_ids : [];
		const tags = [...new Set(ids.map((id) => names[String(id)]).filter((n): n is string => !!n))];
		posts.push({
			id: code,
			url: `https://www.instagram.com/p/${code}/`,
			title: caption || (user ? `Instagram post by @${user}` : 'Instagram post'),
			siteName: 'Instagram',
			...(tags.length ? { tags } : {}),
		});
	}
	const next = json?.next_max_id;
	const more = json?.more_available !== false;
	return { posts, nextMaxId: more && next !== undefined && next !== null && next !== '' ? String(next) : null };
}

/** Pure: signed-in username and csrf token from the accounts/edit HTML. */
export function parseAccountPage(html: string): { username: string | null; csrf: string | null } {
	const u = html.match(/"username":"([A-Za-z0-9._]+)"/);
	const c = html.match(/"csrf_token":"([A-Za-z0-9]+)"/);
	return { username: u ? u[1] : null, csrf: c ? c[1] : null };
}

/** Credits the first sync will cost: one SociaVault post-info per post (assumed 1 credit). */
export function creditWarning(count: number): string | null {
	return count > IG_CREDIT_WARNING_OVER
		? `This will use about ${count} SociaVault credits. Your SociaVault key must be saved in Lazy Reader Settings first, or the posts park as "no key".`
		: null;
}

// Fail closed: no check wired, or the check failed, counts as not admin. A
// failure is logged, not swallowed, so a broken check shows in the console.
async function adminPress(deps: SyncDeps): Promise<boolean> {
	if (!deps.isAdmin) return false;
	try { return (await deps.isAdmin()) === true; }
	catch (e) { console.warn('Instagram sync: could not check the admin role, keeping the hour limit.', e); return false; }
}

export async function runInstagramSync(deps: SyncDeps, kind: InstagramRunKind): Promise<InstagramRunResult> {
	const out: InstagramRunResult = { sent: 0, username: null, stopped: null, message: null };
	const state = await loadState(deps.store, 'instagram');
	if (!state.enabled) return out;
	const manual = kind !== 'scheduled';
	// Schedule after schedule: the shared floor already spaces runs an hour apart
	// (Instagram's start drifts with the jobs before it). A press skips the hour
	// gate for an admin only; any other press keeps it, and a scheduled run soon
	// after any press waits the hour too (the press still records its attempt).
	const scheduleOwnsFloor = kind === 'scheduled' && state.lastAttemptScheduled === true;
	const bypassHour = manual && (await adminPress(deps));
	if (!scheduleOwnsFloor && !bypassHour && state.lastAttemptAt !== null && deps.now() - state.lastAttemptAt < IG_MIN_INTERVAL_MS) {
		out.stopped = 'too-soon';
		const at = new Date(state.lastAttemptAt + IG_MIN_INTERVAL_MS);
		const hhmm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
		out.message = `Instagram sync runs at most once an hour. Try again after ${hhmm}.`;
		return out;
	}
	const previousAttempt = state.lastAttemptAt;
	const previousScheduled = state.lastAttemptScheduled;
	state.running = true;
	state.lastAttemptAt = deps.now();
	state.lastAttemptScheduled = kind === 'scheduled';
	await saveState(deps.store, 'instagram', state);

	const finish = async (stopped: InstagramRunResult['stopped'], message: string | null) => {
		out.stopped = stopped;
		out.message = message;
		state.running = false;
		state.lastRunAt = deps.now();
		if (stopped === 'signed-out') { state.signedOut = true; state.lastError = null; state.lastAttemptAt = previousAttempt; state.lastAttemptScheduled = previousScheduled; }
		else if (stopped) state.lastError = message;
		else { state.lastSuccess = deps.now(); state.lastError = null; state.signedOut = false; }
		state.lastResult = `${out.sent} saved`;
		await saveState(deps.store, 'instagram', state);
		return out;
	};

	try {
		// Who is signed in: shown to the user, and the guard against a wrong account.
		const acc = await deps.fetchFn(IG_ACCOUNT_URL, { credentials: 'include' });
		const account = acc.ok ? parseAccountPage(await acc.text()) : { username: null, csrf: null };
		if (!account.username || !account.csrf) return await finish('signed-out', 'Log in to Instagram in this browser');
		out.username = account.username;

		// Sent by runs that stopped before their end. They are known, but the posts below them
		// may not be: they must not count toward the stop at 3 known posts.
		const carried = new Set((state.unfinished ?? []).map((u) => u.id));
		const known = new Set(state.knownIds.filter((id) => !carried.has(id)));
		const firstRun = state.lastSuccess === null && known.size === 0 && state.olderCursor === null;
		const isOlder = kind === 'older';
		if (isOlder && state.olderExhausted) return await finish(null, 'No older saves left.');

		const igHeaders = { 'X-IG-App-ID': IG_APP_ID, 'X-CSRFToken': account.csrf, 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' };
		// READ-581: read once per run; {} leaves the posts untagged.
		const collectionNames = await fetchCollectionNames(deps, igHeaders);

		let cursor: string | null = isOlder ? state.olderCursor : null;
		// Posts to take this run: 100 for a first or older run; on a sync, 20 until
		// a known post shows up in the list, then no limit (3 known in a row stops).
		let sawKnown = false;
		const limit = () => (isOlder || firstRun ? IG_FIRST_RUN_POSTS : sawKnown ? Infinity : IG_NEW_LIST_POSTS);
		// The limit of a first read is for all of its runs together.
		let total = !isOlder && firstRun ? carried.size : 0;
		let knownRun = 0;
		let first = true;
		let firstSend = true;
		let exhausted = false;
		let capped = false;
		for (;;) {
			if (!first) await deps.sleep(IG_PAGE_DELAY_MS);
			first = false;
			const url = `${IG_LIST_URL}${cursor ? `?max_id=${encodeURIComponent(cursor)}` : ''}`;
			const res = await deps.fetchFn(url, {
				credentials: 'include',
				headers: igHeaders,
			});
			if (res.status === 429) return await finish('rate-limited', 'Instagram asked us to slow down. Try again later.');
			if (res.status === 401 || res.status === 403) return await finish('signed-out', 'Log in to Instagram in this browser');
			if (!res.ok) return await finish('error', `Instagram answered ${res.status}`);
			let json: any;
			try { json = await res.json(); } catch { return await finish('signed-out', 'Log in to Instagram in this browser'); }
			const page = parseSavedPosts(json, collectionNames);
			let stop = false;
			let used = 0;
			const pageFound: SyncPost[] = [];
			for (const p of page.posts) {
				used++;
				if (carried.has(p.id)) continue;
				if (known.has(p.id)) {
					sawKnown = true;
					knownRun++;
					// Later syncs stop after 3 known links in a row (newest first).
					if (!isOlder && !firstRun && knownRun >= IG_STOP_AFTER_KNOWN) { stop = true; break; }
					continue;
				}
				knownRun = 0;
				pageFound.push(p);
				total++;
				if (total >= limit()) { capped = true; break; }
			}

			// Each post is written down as it is sent: a run can be stopped between any two of them.
			for (const post of pageFound) {
				if (!firstSend) await deps.sleep(IG_SEND_GAP_MS);
				firstSend = false;
				const sent = await sendWithRetry(deps, post, undefined);
				if (sent.status === 401) return await finish('token', 'Lazy Reader did not accept the token. Copy it again from Lazy Reader, Settings.');
				if (!sent.ok) return await finish('error', sent.error || `Lazy Reader answered ${sent.status ?? 'nothing'}`);
				out.sent++;
				state.knownIds.push(post.id);
				if (!isOlder) (state.unfinished ??= []).push({ id: post.id, list: IG_SAVED_LIST, mode: 'sync' });
				await saveState(deps.store, 'instagram', state);
			}

			// Stopped inside a page at the limit: keep the cursor on this page, so
			// Load older fetches it again and the known ids skip what was sent.
			if (capped && used < page.posts.length) break;
			cursor = page.nextMaxId;
			if (!cursor) { exhausted = true; break; }
			if (stop || capped) break;
		}
		// A sync that hit the new-list limit hands the rest to Load older.
		if (isOlder || firstRun || (capped && !sawKnown)) {
			state.olderCursor = cursor;
			state.olderExhausted = exhausted;
		}
		// Load older reads other pages, so a sync that did not finish still has its own to go back to.
		if (!isOlder) delete state.unfinished;
		return await finish(null, null);
	} catch (e) {
		return await finish('error', e instanceof Error ? e.message : String(e));
	}
}
