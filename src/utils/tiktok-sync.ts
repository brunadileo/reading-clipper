// READ-581: bring the user's TikTok Favorites and favorite collections into
// LazyReader as links (the Lazy Reader server reads a TikTok link itself:
// caption plus transcript). A collection's name goes along as a tag. Runs on
// the shared list runner. Every call uses the browser's own cookies; no cookie
// is read and no request is signed.
//
// PROBED LIVE 2026-12-10 (signed-in Chrome, loaded extension, structure only):
//   A fetch of https://www.tiktok.com/ gets a ~1.4 KB placeholder page with no
//     account in it, from the worker and from a tiktok.com page alike. The
//     account is only in a page TikTok rendered: the element
//     #__UNIVERSAL_DATA_FOR_REHYDRATION__ holds JSON ->
//     __DEFAULT_SCOPE__['webapp.app-context'].user { uid, secUid, uniqueId }.
//     So the account is read from a TikTok tab (deps.pageRead) and the list
//     calls are sent from that tab too (deps.pageFetch).
//   From a tiktok.com page, unsigned, an account with no favorites:
//     GET /api/user/collect/item_list/ and /api/user/collection_list/ -> 200
//     { statusCode: 0, hasMore: false, cursor: "0", total: 0 } (no list key).
// ASSUMED (from a competitor's approach notes; no account with favorites was
// available to probe, so a non-empty answer to an unsigned call is unproven):
//   GET /api/user/collection_list/?aid=1988&count=30&cursor=0&secUid=<s>
//     -> { collectionList: [{ collectionId, name, total }], hasMore, cursor }
//   GET /api/collection/item_list/?aid=1988&collectionId=<id>&count=30&cursor=<c>&sourceType=113
//   GET /api/user/collect/item_list/?aid=1988&count=30&cursor=<c>&secUid=<s>
//     -> { itemList: [{ id, desc, author: { uniqueId }, imagePost? }], hasMore, cursor, statusCode }
//   TikTok may answer an unsigned call with 200 and an empty body, or a non-zero
//   statusCode. That is shown as an error, never as "0 saved".
import { type SyncDeps, type SyncPost } from './sync-core';
import { checkListStatus, runListSync, SyncStop, titleFrom, type ListPage, type ListRunKind, type ListSource, type SyncList } from './sync-list';

export const TIKTOK_HOME_URL = 'https://www.tiktok.com/';
export const TIKTOK_COLLECTION_LIST_URL = 'https://www.tiktok.com/api/user/collection_list/';
export const TIKTOK_COLLECTION_ITEMS_URL = 'https://www.tiktok.com/api/collection/item_list/';
export const TIKTOK_FAVORITES_URL = 'https://www.tiktok.com/api/user/collect/item_list/';
export const TIKTOK_AID = '1988';
export const TIKTOK_PAGE_SIZE = 30;
// Only the first page of the collection list is read; more than this many are left out.
export const TIKTOK_MAX_COLLECTIONS = 20;
export const TIKTOK_UNANSWERED = 'TikTok did not answer the clipper. It only answers requests signed by its own page, so favorites cannot be read yet.';

export interface TiktokUser {
	uid: string | null;
	secUid: string | null;
	uniqueId: string | null;
}

export interface TiktokCollection {
	id: string;
	name: string;
	total: number;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

export const TIKTOK_DATA_ID = '__UNIVERSAL_DATA_FOR_REHYDRATION__';

/** Pure: the signed-in user from the TikTok home page HTML (no DOM in the worker). */
export function parseUser(html: string): TiktokUser {
	const m = String(html ?? '').match(/<script[^>]*\bid=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/i);
	return parseUserData(m ? m[1] : null);
}

/** Pure: the signed-in user from the text of the page's rehydration element. */
export function parseUserData(text: string | null | undefined): TiktokUser {
	const none: TiktokUser = { uid: null, secUid: null, uniqueId: null };
	if (!text) return none;
	let data: any;
	try { data = JSON.parse(text); } catch { return none; }
	const user = data?.__DEFAULT_SCOPE__?.['webapp.app-context']?.user;
	if (!user || typeof user !== 'object') return none;
	return { uid: str(user.uid), secUid: str(user.secUid), uniqueId: str(user.uniqueId) };
}

/** Pure: a collection list response to collections (ones without an id or a name are dropped). */
export function parseCollections(json: any): TiktokCollection[] {
	const list = Array.isArray(json?.collectionList) ? json.collectionList : [];
	const out: TiktokCollection[] = [];
	for (const c of list) {
		const id = String(c?.collectionId ?? '');
		const name = str(c?.name);
		if (!/^\d+$/.test(id) || !name) continue;
		const total = Number(c?.total);
		out.push({ id, name, total: Number.isFinite(total) ? total : 0 });
	}
	return out;
}

/** Pure: one item_list response to posts (links only) and the next cursor. */
export function parseItems(json: any, tags?: string[]): ListPage {
	const items = Array.isArray(json?.itemList) ? json.itemList : [];
	const posts: SyncPost[] = [];
	for (const it of items) {
		const id = String(it?.id ?? '');
		const user = String(it?.author?.uniqueId ?? '');
		if (!/^\d+$/.test(id) || !/^[A-Za-z0-9._]+$/.test(user)) continue;
		const kind = it?.imagePost ? 'photo' : 'video';
		const post: SyncPost = {
			id,
			url: `https://www.tiktok.com/@${user}/${kind}/${id}`,
			title: titleFrom(it?.desc, `TikTok by @${user}`),
			siteName: 'TikTok',
		};
		if (tags && tags.length) post.tags = [...tags];
		posts.push(post);
	}
	const cursor = json?.cursor;
	const more = json?.hasMore === true && items.length > 0 && cursor !== undefined && cursor !== null && cursor !== '';
	return { posts, next: more ? String(cursor) : null };
}

// The body as JSON, or null for an empty or unreadable one. HTTP errors stop the run first.
// Sent from a TikTok tab when the runner offers one (the context probed live), else from the worker.
async function getJson(deps: SyncDeps, url: string): Promise<any | null> {
	let status: number;
	let body: string;
	if (deps.pageFetch) {
		({ status, text: body } = await deps.pageFetch(TIKTOK_HOME_URL, url, { method: 'GET', headers: {}, body: '' }));
		if (status === 0) throw new SyncStop('error', TIKTOK_UNANSWERED);
	} else {
		const res = await deps.fetchFn(url, { credentials: 'include' });
		status = res.status;
		body = status >= 200 && status < 300 ? await res.text() : '';
	}
	checkListStatus(status, 'TikTok');
	try {
		return body.trim() ? JSON.parse(body) : null;
	} catch {
		return null;
	}
}

// A real answer: an object whose statusCode is 0 (or absent) and that carries a list or says it is at the end.
const answered = (json: any): boolean =>
	!!json && typeof json === 'object' && (json.statusCode === undefined || Number(json.statusCode) === 0) &&
	(Array.isArray(json.itemList) || json.hasMore === false);

function itemList(deps: SyncDeps, key: string, base: string, extra: string, tags: string[] | undefined, mustAnswer: boolean): SyncList {
	return {
		key,
		async fetchPage(cursor) {
			const c = cursor ?? '0';
			const json = await getJson(
				deps,
				`${base}?aid=${TIKTOK_AID}&count=${TIKTOK_PAGE_SIZE}&cursor=${encodeURIComponent(c)}${extra}`,
			);
			if (!answered(json)) {
				// First page of favorites, or any later page: say so, so a list is never marked finished
				// on an unreadable answer. Only an optional list's first page counts as "no such list".
				if (mustAnswer || cursor !== null) throw new SyncStop('error', TIKTOK_UNANSWERED);
				return { posts: [], next: null };
			}
			const page = parseItems(json, tags);
			// A cursor that does not move would loop forever.
			if (page.next === c) page.next = null;
			return page;
		},
	};
}

export function tiktokSource(): ListSource {
	return {
		service: 'tiktok',
		async lists(deps) {
			let user: TiktokUser;
			if (deps.pageRead) {
				user = parseUserData(await deps.pageRead(TIKTOK_HOME_URL, TIKTOK_DATA_ID));
			} else {
				const home = await deps.fetchFn(TIKTOK_HOME_URL, { credentials: 'include' });
				checkListStatus(home.status, 'TikTok');
				user = parseUser(await home.text());
			}
			if (!user.secUid) throw new SyncStop('signed-out', 'Sign in to TikTok in this browser');
			const secUid = encodeURIComponent(user.secUid);

			const make = (key: string, base: string, extra: string, tags: string[] | undefined, mustAnswer: boolean) =>
				itemList(deps, key, base, extra, tags, mustAnswer);

			const lists: SyncList[] = [];
			// A collection list that cannot be read means no collection lists, not a stopped run.
			let collections: TiktokCollection[] = [];
			try {
				const json = await getJson(deps, `${TIKTOK_COLLECTION_LIST_URL}?aid=${TIKTOK_AID}&count=${TIKTOK_PAGE_SIZE}&cursor=0&secUid=${secUid}`);
				collections = parseCollections(json);
			} catch {
				collections = [];
			}
			for (const c of collections.filter((x) => x.total > 0).slice(0, TIKTOK_MAX_COLLECTIONS)) {
				lists.push(make(`collection:${c.id}`, TIKTOK_COLLECTION_ITEMS_URL, `&collectionId=${encodeURIComponent(c.id)}&sourceType=113`, [c.name], false));
			}
			lists.push(make('favorites', TIKTOK_FAVORITES_URL, `&secUid=${secUid}`, undefined, true));
			return lists;
		},
	};
}

export const runTiktokSync = (deps: SyncDeps, kind: ListRunKind) => runListSync(deps, tiktokSource(), kind);
