import { describe, it, expect } from 'vitest';
import {
	tiktokCollectionListAssumed, tiktokCollectionPageAssumed, tiktokFavoritesAssumed, tiktokHomeSignedInAssumed, tiktokHomeSignedOutAssumed,
} from './fixtures/tiktok-favorites.assumed';
import { parseCollections, parseItems, parseUser, runTiktokSync, TIKTOK_MAX_COLLECTIONS, TIKTOK_UNANSWERED } from './tiktok-sync';
import { LIST_PAGE_DELAY_MS } from './sync-list';
import { emptyState, type SyncPost } from './sync-core';
import { makeDeps, memoryStore, type Route } from './sync-test-helpers';

const enabled = (extra: any = {}) => memoryStore({ 'sync:tiktok': { ...emptyState(), enabled: true, ...extra } });
const vid = (n: number) => `73${String(n).padStart(8, '0')}`;
const item = (n: number) => ({ id: vid(n), desc: `clip ${n}`, author: { uniqueId: 'maker' }, video: { duration: 5 } });
const cursorOf = (url: string) => url.match(/[?&]cursor=([^&]*)/)?.[1] ?? '';

interface Opts {
	home?: { status?: number; text?: string };
	collections?: { status?: number; json?: any; text?: string };
	// collectionId -> items of its single page
	colItems?: Record<string, any[]>;
	// favorites page by cursor ('0' first); default: one page of the given items
	fav?: (cursor: string) => { status?: number; json?: any; text?: string };
	favItems?: any[];
}

function ttRoute(o: Opts = {}): Route {
	return (url) => {
		if (url === 'https://www.tiktok.com/') return o.home ?? { text: tiktokHomeSignedInAssumed };
		if (url.includes('/api/user/collection_list/')) return o.collections ?? { json: { statusCode: 0, hasMore: false, collectionList: [] } };
		if (url.includes('/api/collection/item_list/')) {
			const id = url.match(/collectionId=(\d+)/)?.[1] ?? '';
			return { json: { statusCode: 0, hasMore: false, cursor: '0', itemList: o.colItems?.[id] ?? [] } };
		}
		if (url.includes('/api/user/collect/item_list/')) {
			if (o.fav) return o.fav(cursorOf(url));
			return { json: { statusCode: 0, hasMore: false, cursor: '0', itemList: o.favItems ?? [] } };
		}
	};
}

// Deps whose send also records the tags.
function withTags(over: Parameters<typeof makeDeps>[0]) {
	const posts: SyncPost[] = [];
	const made = makeDeps({ ...over, send: async (post: SyncPost, text: string | undefined) => { posts.push(post); void text; return { ok: true, status: 200 }; } } as any);
	return { ...made, posts };
}

describe('TikTok parsers (assumed shapes)', () => {
	it('reads uid, secUid and uniqueId from the signed-in home page', () => {
		expect(parseUser(tiktokHomeSignedInAssumed)).toEqual({ uid: '6800000000000000001', secUid: 'MS4wLjABAAAAfakeSecUid_0001', uniqueId: 'reader_test' });
	});
	it('signed out, no script or bad JSON: no secUid', () => {
		expect(parseUser(tiktokHomeSignedOutAssumed).secUid).toBeNull();
		expect(parseUser('<html>nothing</html>').secUid).toBeNull();
		expect(parseUser('<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">{oops</script>').secUid).toBeNull();
	});
	it('collections: keeps id and name, total as a number', () => {
		expect(parseCollections(tiktokCollectionListAssumed)).toEqual([
			{ id: '7400000000000000001', name: 'Recipes', total: 2 },
			{ id: '7400000000000000002', name: 'Empty one', total: 0 },
			{ id: '7400000000000000003', name: 'Travel', total: 5 },
		]);
		expect(parseCollections(null)).toEqual([]);
	});
	it('items: video and photo links, skips a bad id and a missing author, cursor from hasMore', () => {
		const page = parseItems(tiktokFavoritesAssumed);
		expect(page.posts.map((p) => p.url)).toEqual([
			'https://www.tiktok.com/@folder.person/video/7300000000000000001',
			'https://www.tiktok.com/@photo_person/photo/7300000000000000002',
		]);
		expect(page.posts[0].title).toBe('How to fold a fitted sheet');
		expect(page.posts[1].title).toBe('TikTok by @photo_person');
		expect(page.posts[0].siteName).toBe('TikTok');
		expect(page.posts[0].text).toBeUndefined();
		expect(page.posts[0].tags).toBeUndefined();
		expect(page.next).toBe('1733800000000');
	});
	it('items: tags are copied onto each post; no next cursor at the end or on an empty page', () => {
		expect(parseItems(tiktokCollectionPageAssumed, ['Recipes']).posts[0].tags).toEqual(['Recipes']);
		expect(parseItems(tiktokCollectionPageAssumed).next).toBeNull();
		expect(parseItems({ hasMore: true, cursor: '5', itemList: [] }).next).toBeNull();
		expect(parseItems({ hasMore: true, cursor: 5, itemList: [item(1)] }).next).toBe('5');
	});
});

describe('runTiktokSync', () => {
	it('does nothing while the switch is off', async () => {
		const { deps, fetchFn } = makeDeps({ route: ttRoute() });
		await runTiktokSync(deps, 'sync');
		expect(fetchFn.calls).toEqual([]);
	});

	it('signed out: a plain stop and no list call', async () => {
		const { deps, fetchFn, store } = makeDeps({ route: ttRoute({ home: { text: tiktokHomeSignedOutAssumed } }), store: enabled() });
		const r = await runTiktokSync(deps, 'sync');
		expect(r.stopped).toBe('signed-out');
		expect(r.message).toBe('Sign in to TikTok in this browser');
		expect(fetchFn.calls).toHaveLength(1);
		expect(store.data['sync:tiktok'].signedOut).toBe(true);
	});

	it('sends credentials and no signing headers on every call', async () => {
		const inits: any[] = [];
		const inner = ttRoute({ favItems: [item(1)] });
		const route: Route = (url, init) => { inits.push(init); return inner(url, init); };
		const { deps } = makeDeps({ route, store: enabled() });
		await runTiktokSync(deps, 'sync');
		expect(inits.length).toBeGreaterThan(2);
		for (const i of inits) expect(i).toEqual({ credentials: 'include' });
	});

	it('collections run first and tag; the same video is not sent again from favorites; links have no text', async () => {
		const route = ttRoute({
			collections: { json: tiktokCollectionListAssumed },
			colItems: { '7400000000000000001': [item(1), item(2)], '7400000000000000003': [item(3)] },
			favItems: [item(2), item(4)],
		});
		const { deps, posts, fetchFn } = withTags({ route, store: enabled() });
		const r = await runTiktokSync(deps, 'sync');
		expect(r.stopped).toBeNull();
		expect(r.sent).toBe(4);
		expect(posts.map((p) => p.id)).toEqual([vid(1), vid(2), vid(3), vid(4)]);
		expect(posts.map((p) => p.tags)).toEqual([['Recipes'], ['Recipes'], ['Travel'], undefined]);
		expect(posts[0].url).toBe(`https://www.tiktok.com/@maker/video/${vid(1)}`);
		// The empty collection (total 0) and the one without an id are never read.
		expect(fetchFn.calls.some((u) => u.includes('collectionId=7400000000000000002'))).toBe(false);
		expect(fetchFn.calls.filter((u) => u.includes('/api/collection/item_list/'))).toHaveLength(2);
		const st = deps.store;
		expect(Object.keys((await st.get('sync:tiktok')).cursors)).toEqual(['collection:7400000000000000001', 'collection:7400000000000000003', 'favorites']);
	});

	it('links are sent without text', async () => {
		const { deps, sent } = makeDeps({ route: ttRoute({ favItems: [item(1)] }), store: enabled() });
		await runTiktokSync(deps, 'sync');
		expect(sent).toEqual([{ id: vid(1), url: `https://www.tiktok.com/@maker/video/${vid(1)}`, text: undefined }]);
	});

	it('requests carry the assumed parameters', async () => {
		const route = ttRoute({ collections: { json: tiktokCollectionListAssumed }, colItems: { '7400000000000000001': [item(1)] }, favItems: [item(2)] });
		const { deps, fetchFn } = makeDeps({ route, store: enabled() });
		await runTiktokSync(deps, 'sync');
		const list = fetchFn.calls.find((u) => u.includes('collection_list'))!;
		expect(list).toContain('aid=1988');
		expect(list).toContain('secUid=MS4wLjABAAAAfakeSecUid_0001');
		expect(fetchFn.calls.find((u) => u.includes('/api/collection/item_list/'))).toContain('sourceType=113');
		expect(fetchFn.calls.find((u) => u.includes('/api/user/collect/item_list/'))).toContain('secUid=MS4wLjABAAAAfakeSecUid_0001');
	});

	it('reads at most 20 collections', async () => {
		const many = Array.from({ length: 25 }, (_, i) => ({ collectionId: String(9000 + i), name: `C${i}`, total: 1 }));
		const { deps, fetchFn } = makeDeps({ route: ttRoute({ collections: { json: { collectionList: many } } }), store: enabled() });
		await runTiktokSync(deps, 'sync');
		expect(TIKTOK_MAX_COLLECTIONS).toBe(20);
		expect(fetchFn.calls.filter((u) => u.includes('/api/collection/item_list/'))).toHaveLength(20);
	});

	it('an empty body on favorites is a visible error, not "0 saved"', async () => {
		const { deps, store } = makeDeps({ route: ttRoute({ fav: () => ({ text: '' }) }), store: enabled() });
		const r = await runTiktokSync(deps, 'sync');
		expect(r.stopped).toBe('error');
		expect(r.message).toBe(TIKTOK_UNANSWERED);
		expect(store.data['sync:tiktok'].lastError).toBe(TIKTOK_UNANSWERED);
		expect(store.data['sync:tiktok'].lastSuccess).toBeNull();
	});

	it('a non-zero statusCode or a missing itemList on favorites is the same visible error', async () => {
		for (const json of [{ statusCode: 10201, hasMore: false }, { statusCode: 0, hasMore: true, cursor: '3' }, 'nope']) {
			const { deps } = makeDeps({ route: ttRoute({ fav: () => ({ json }) }), store: enabled() });
			const r = await runTiktokSync(deps, 'sync');
			expect(r.stopped).toBe('error');
			expect(r.message).toBe(TIKTOK_UNANSWERED);
		}
	});

	// READ-581, probed live 2026-12-10: a fetch of the home page gets a placeholder with no account,
	// so the account is read from a TikTok tab and the list calls are sent from that tab.
	describe('through a TikTok tab (pageRead and pageFetch)', () => {
		const DATA = JSON.stringify({ __DEFAULT_SCOPE__: { 'webapp.app-context': { user: { uid: '1', secUid: 'MS4wLjABAAAAfakeSecUid_0001', uniqueId: 'me' } } } });
		const viaPage = (o: Opts, data: string | null) => {
			const route = ttRoute(o);
			const pageCalls: Array<{ pageUrl: string; url: string; init: any }> = [];
			const pageFetch = async (pageUrl: string, url: string, init: any) => {
				pageCalls.push({ pageUrl, url, init });
				const hit: any = route(url) ?? { status: 404 };
				return { status: hit.status ?? 200, text: hit.text ?? JSON.stringify(hit.json ?? '') };
			};
			const reads: string[] = [];
			const pageRead = async (pageUrl: string, id: string) => { reads.push(`${pageUrl}#${id}`); return data; };
			// The worker's own fetch of the home page gets the placeholder: it must not be what decides.
			const made = makeDeps({ route: ttRoute({ ...o, home: { text: '<html><script id="slardar-config"></script></html>' } }), store: enabled(), pageFetch, pageRead });
			return { ...made, pageCalls, reads };
		};

		it('reads the account from the tab and sends every list call from the tab, none from the worker', async () => {
			const { deps, sent, fetchFn, pageCalls, reads } = viaPage({ favItems: [item(1), item(2)] }, DATA);
			const r = await runTiktokSync(deps, 'sync');
			expect(r.stopped).toBeNull();
			expect(sent.map((p) => p.id)).toEqual([vid(1), vid(2)]);
			expect(reads).toEqual(['https://www.tiktok.com/#__UNIVERSAL_DATA_FOR_REHYDRATION__']);
			expect(fetchFn.calls).toEqual([]);
			expect(pageCalls.every((c) => c.pageUrl === 'https://www.tiktok.com/' && c.init.method === 'GET' && c.init.body === '')).toBe(true);
			expect(pageCalls.find((c) => c.url.includes('/api/user/collect/item_list/'))!.url).toContain('secUid=MS4wLjABAAAAfakeSecUid_0001');
		});

		it('the live empty answer (no list key, total 0) is "0 saved"', async () => {
			const empty = { statusCode: 0, status_code: 0, status_msg: '', hasMore: false, cursor: '0', total: 0, extra: {}, log_pb: {} };
			const { deps, store } = viaPage({ collections: { json: empty }, fav: () => ({ json: empty }) }, DATA);
			const r = await runTiktokSync(deps, 'sync');
			expect(r.stopped).toBeNull();
			expect(store.data['sync:tiktok'].lastResult).toBe('0 saved');
		});

		it('a tab with no account in it is signed out, with no list call', async () => {
			for (const data of [null, '{"__DEFAULT_SCOPE__":{"webapp.app-context":{}}}', 'not json']) {
				const { deps, pageCalls } = viaPage({}, data);
				const r = await runTiktokSync(deps, 'sync');
				expect(r.stopped).toBe('signed-out');
				expect(pageCalls).toEqual([]);
			}
		});

		it('a request the tab could not send is the visible TikTok error', async () => {
			const { deps } = viaPage({}, DATA);
			deps.pageFetch = async () => ({ status: 0, text: 'TypeError: Failed to fetch' });
			const r = await runTiktokSync(deps, 'sync');
			expect(r.stopped).toBe('error');
			expect(r.message).toBe(TIKTOK_UNANSWERED);
		});
	});

	it('a truly empty favorites list is fine', async () => {
		for (const json of [{ statusCode: 0, hasMore: false, itemList: [] }, { statusCode: 0, hasMore: false }]) {
			const { deps, store } = makeDeps({ route: ttRoute({ fav: () => ({ json }) }), store: enabled() });
			const r = await runTiktokSync(deps, 'sync');
			expect(r.stopped).toBeNull();
			expect(r.sent).toBe(0);
			expect(store.data['sync:tiktok'].lastResult).toBe('0 saved');
			expect(store.data['sync:tiktok'].lastError).toBeNull();
		}
	});

	it('a collection list that fails still runs favorites', async () => {
		const failures = [{ status: 500 }, { text: '' }, { text: '{not json' }, { status: 429 }];
		for (const collections of failures) {
			const { deps, sent } = makeDeps({ route: ttRoute({ collections, favItems: [item(7)] }), store: enabled() });
			const r = await runTiktokSync(deps, 'sync');
			expect(r.stopped).toBeNull();
			expect(sent.map((s) => s.id)).toEqual([vid(7)]);
		}
	});

	it('pages by hasMore and cursor, with the page delay between pages', async () => {
		const pages: Record<string, any> = {
			'0': { statusCode: 0, hasMore: true, cursor: 'c1', itemList: [item(1), item(2)] },
			c1: { statusCode: 0, hasMore: true, cursor: 'c2', itemList: [item(3)] },
			c2: { statusCode: 0, hasMore: false, cursor: 'c3', itemList: [item(4)] },
		};
		const { deps, sent, sleeps, store, fetchFn } = makeDeps({ route: ttRoute({ fav: (c) => ({ json: pages[c] }) }), store: enabled() });
		const r = await runTiktokSync(deps, 'sync');
		expect(r.sent).toBe(4);
		expect(sent.map((s) => s.id)).toEqual([vid(1), vid(2), vid(3), vid(4)]);
		expect(fetchFn.calls.filter((u) => u.includes('/api/user/collect/item_list/')).map(cursorOf)).toEqual(['0', 'c1', 'c2']);
		expect(sleeps.filter((s) => s === LIST_PAGE_DELAY_MS)).toHaveLength(2);
		expect(store.data['sync:tiktok'].cursors.favorites).toEqual({ older: null, exhausted: true, started: true });
		expect(store.data['sync:tiktok'].olderExhausted).toBe(true);
	});

	it('a cursor that does not move ends the list instead of looping', async () => {
		const fav = () => ({ json: { statusCode: 0, hasMore: true, cursor: '0', itemList: [item(1)] } });
		const { deps, fetchFn } = makeDeps({ route: ttRoute({ fav }), store: enabled() });
		const r = await runTiktokSync(deps, 'sync');
		expect(r.stopped).toBeNull();
		expect(fetchFn.calls.filter((u) => u.includes('/api/user/collect/item_list/'))).toHaveLength(1);
	});

	it('a later sync stops after 3 known videos in a row', async () => {
		const known = [vid(4), vid(5), vid(6)];
		const state = { knownIds: known, lastSuccess: 5, cursors: { favorites: { older: null, exhausted: true, started: true } } };
		const fav = (c: string) => ({ json: { statusCode: 0, hasMore: c === '0', cursor: 'c1', itemList: [1, 2, 3, 4, 5, 6, 7].map(item) } });
		const { deps, sent, fetchFn } = makeDeps({ route: ttRoute({ fav }), store: enabled(state) });
		await runTiktokSync(deps, 'sync');
		expect(sent.map((s) => s.id)).toEqual([vid(1), vid(2), vid(3)]);
		expect(fetchFn.calls.filter((u) => u.includes('/api/user/collect/item_list/'))).toHaveLength(1);
	});

	it('429 on the favorites list stops with a plain message', async () => {
		const { deps, store } = makeDeps({ route: ttRoute({ fav: () => ({ status: 429 }) }), store: enabled() });
		const r = await runTiktokSync(deps, 'sync');
		expect(r.stopped).toBe('rate-limited');
		expect(r.message).toBe('TikTok asked us to slow down. Try again later.');
		expect(store.data['sync:tiktok'].lastError).toBe(r.message);
	});

	it('a 403 on the home page counts as signed out', async () => {
		const { deps } = makeDeps({ route: ttRoute({ home: { status: 403, text: '' } }), store: enabled() });
		expect((await runTiktokSync(deps, 'sync')).stopped).toBe('signed-out');
	});

	it('a rejected Lazy Reader token stops the run', async () => {
		const { deps } = makeDeps({ route: ttRoute({ favItems: [item(1)] }), store: enabled(), sends: [{ ok: false, status: 401 }] });
		expect((await runTiktokSync(deps, 'sync')).stopped).toBe('token');
	});
});
