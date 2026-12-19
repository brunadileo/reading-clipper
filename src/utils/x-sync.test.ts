import { describe, it, expect } from 'vitest';
import { xTimelineAssumed as fixture } from './fixtures/x-timeline.assumed';
import {
	X_FALLBACK_BEARER, X_FALLBACK_QUERY_IDS, X_THREAD_GAP_MS, buildFeatures, expandText, missingFeatures, parseBundleConfig,
	parseFolders, parseMainScriptUrl, parseThread, parseTimeline, parseTwid, runXSync, sessionFrom, toPost, xSource,
} from './x-sync';
import { emptyState, type SyncPost } from './sync-core';
import { makeDeps, memoryStore, type Route } from './sync-test-helpers';

const BUNDLE_URL = 'https://abs.twimg.com/responsive-web/client-web/main.a1b2c3d4.js';
const enabled = (extra: any = {}) => memoryStore({ 'sync:x': { ...emptyState(), enabled: true, ...extra } });
const cookie = async (_url: string, name: string) => (name === 'ct0' ? 'csrf-test' : name === 'twid' ? '"u%3D4242"' : null);

type Answer = { status?: number; json?: any; text?: string };
type Handler = (vars: any, url: string, init?: RequestInit) => Answer | undefined;

// x.com: the bookmarks page and bundle (unless bundle is false), then GraphQL by operation name.
function xRoute(ops: Record<string, Handler>, opts: { bundle?: boolean } = {}): Route {
	return (url, init) => {
		if (url === 'https://x.com/i/bookmarks') return opts.bundle === false ? { status: 503 } : { text: fixture.bookmarksHtml };
		if (url === BUNDLE_URL) return { text: fixture.mainJs };
		const m = url.match(/^https:\/\/x\.com\/i\/api\/graphql\/[\w-]+\/(\w+)\?/);
		if (m && ops[m[1]]) return ops[m[1]](JSON.parse(new URL(url).searchParams.get('variables')!), url, init);
	};
}

const noFolders: Handler = () => ({ json: { data: { viewer: { user_results: { result: { bookmark_collections_slice: { items: [], slice_info: {} } } } } } } });

const tweet = (id: string, legacy: any = {}) => ({
	entryId: `tweet-${id}`,
	content: { itemContent: { tweet_results: { result: {
		__typename: 'Tweet', rest_id: id,
		core: { user_results: { result: { rest_id: '9', legacy: { screen_name: 'tester', name: 'Tester' } } } },
		legacy: { full_text: `post ${id}`, conversation_id_str: id, ...legacy },
	} } } },
});

// A timeline answer under `root`, always with a bottom cursor (X sends one past the end too).
function timelineJson(entries: any[], next: string, root: 'bookmarks' | 'folder' | 'likes' = 'bookmarks') {
	const instructions = [{ type: 'TimelineAddEntries', entries: [...entries, { entryId: 'cursor-top-0', content: { value: 'TOP' } }, { entryId: `cursor-bottom-${next}`, content: { value: next } }] }];
	const timeline = { timeline: { instructions } };
	if (root === 'likes') return { data: { user: { result: { timeline } } } };
	if (root === 'folder') return { data: { bookmark_collection_timeline: timeline } };
	return { data: { bookmark_timeline_v2: timeline } };
}

// `ids` newest first, 100 a page, cursors c1, c2, ...; past the end an empty page that still has a cursor.
function paged(ids: string[], root: 'bookmarks' | 'folder' | 'likes' = 'bookmarks'): Handler {
	return (vars) => {
		const n = vars.cursor ? Number(String(vars.cursor).slice(1)) : 0;
		return { json: timelineJson(ids.slice(n * 100, n * 100 + 100).map((id) => tweet(id)), `c${n + 1}`, root) };
	};
}

const ids = (from: number, count: number) => Array.from({ length: count }, (_, i) => String(from + i));
const opCalls = (calls: string[], op: string) => calls.filter((u) => u.includes(`/${op}?`));
const varsOf = (url: string) => JSON.parse(new URL(url).searchParams.get('variables')!);

describe('X parsers (assumed shapes)', () => {
	it('finds the main bundle URL in the bookmarks page', () => {
		expect(parseMainScriptUrl(fixture.bookmarksHtml)).toBe(BUNDLE_URL);
		expect(parseMainScriptUrl('<html>no scripts</html>')).toBeNull();
	});

	it('reads the bearer and each operation from the bundle, in either key order', () => {
		const cfg = parseBundleConfig(fixture.mainJs);
		expect(cfg.bearer).toBe(fixture.bearer);
		expect(cfg.ops.Bookmarks).toEqual({ queryId: 'bmFixQ1', featureSwitches: ['graphql_timeline_v2_bookmark_timeline', 'verified_phone_label_enabled', 'fixture_new_switch'], fieldToggles: [] });
		expect(cfg.ops.Likes).toEqual({ queryId: 'lkFixQ2', featureSwitches: ['rweb_tipjar_consumption_enabled'], fieldToggles: ['withArticlePlainText'] });
		expect(cfg.ops.BookmarkFoldersSlice).toEqual({ queryId: 'fsFixQ3', featureSwitches: null, fieldToggles: null });
		expect(cfg.ops.TweetDetail?.queryId).toBe('tdFixQ5');
		expect(parseBundleConfig('nothing here')).toEqual({ bearer: null, ops: {} });
	});

	it('maps switch names to booleans, false only for the ones X sends off', () => {
		expect(buildFeatures(['a_new_switch', 'verified_phone_label_enabled'])).toEqual({ a_new_switch: true, verified_phone_label_enabled: false });
		const def = buildFeatures(null);
		expect(def.longform_notetweets_consumption_enabled).toBe(true);
		expect(def.responsive_web_enhance_cards_enabled).toBe(false);
	});

	it('builds the run config from the bundle, with fallbacks for what is missing', () => {
		const s = sessionFrom(parseBundleConfig(fixture.mainJs), 'c');
		expect(s.bearer).toBe(fixture.bearer);
		expect(s.ops.Bookmarks.features).toEqual({ graphql_timeline_v2_bookmark_timeline: true, verified_phone_label_enabled: false, fixture_new_switch: true });
		expect(s.ops.TweetDetail.fieldToggles).toEqual({ withArticleRichContentState: true, withGrokAnalyze: false });
		const none = sessionFrom(null, 'c');
		expect(none.bearer).toBe(X_FALLBACK_BEARER);
		expect(none.ops.Bookmarks.queryId).toBe(X_FALLBACK_QUERY_IDS.Bookmarks);
		expect(none.ops.BookmarkFoldersSlice.queryId).toBeNull();
		expect(none.ops.Likes.queryId).toBeNull();
		expect(none.ops.TweetDetail.fieldToggles?.withArticleRichContentState).toBe(true);
	});

	it('reads a Bookmarks page: skips the tombstone and the promoted post, keeps the bottom cursor', () => {
		const page = parseTimeline(fixture.bookmarks);
		expect(page.tweets.map((t) => t.id)).toEqual(['1001', '1002', '1006', '1007']);
		expect(page.next).toBe('CURSOR_BOTTOM_1');
	});

	it('turns each kind of post into the right text', () => {
		const [plain, note, quote, limited] = parseTimeline(fixture.bookmarks).tweets;
		expect(toPost(plain)).toEqual({
			id: '1001', url: 'https://x.com/example_writer/status/1001', title: 'Notes on reading & writing', siteName: 'X',
			text: 'Example Writer (@example_writer)\n\nNotes on reading & writing',
		});
		expect(note.text).toBe('A long post that goes past the limit.\n\nSecond paragraph with a link https://example.org/long');
		expect(note.screenName).toBe('example_writer');
		expect(quote.text).toBe('Worth a read https://example.com/article and the post below\n\n> @quoted_person: The quoted post\n> with two lines');
		expect(toPost(quote).title).toBe('Worth a read https://example.com/article and the post below');
		expect(toPost(limited).url).toBe('https://x.com/limited_author/status/1007');
	});

	it('flags only posts that are part of their author\'s own thread', () => {
		const flags = parseTimeline(fixture.bookmarks).tweets.map((t) => [t.id, t.selfThread]);
		expect(flags).toEqual([['1001', false], ['1002', true], ['1006', false], ['1007', false]]);
		const reply = parseTimeline(timelineJson([tweet('5', { conversation_id_str: '4', in_reply_to_user_id_str: '9' })], 'x')).tweets[0];
		expect(reply.selfThread).toBe(true);
		const other = parseTimeline(timelineJson([tweet('6', { conversation_id_str: '4', in_reply_to_user_id_str: '77' })], 'x')).tweets[0];
		expect(other.selfThread).toBe(false);
	});

	it('a page with no tweet entries ends the list even with a bottom cursor', () => {
		expect(parseTimeline(timelineJson([], 'c9')).next).toBeNull();
		expect(parseTimeline({}).next).toBeNull();
	});

	it('expands t.co links, longest first, and drops the given ones', () => {
		const urls = [{ url: 'https://t.co/ab', expanded_url: 'https://a.example' }, { url: 'https://t.co/abc', expanded_url: 'https://b.example' }];
		expect(expandText('x https://t.co/abc y https://t.co/ab https://t.co/media', urls, ['https://t.co/media'])).toBe('x https://b.example y https://a.example');
		expect(expandText('1 &lt; 2 &amp;&amp; 3 &gt; 2')).toBe('1 < 2 && 3 > 2');
	});

	it('reads bookmark folders', () => {
		expect(parseFolders(fixture.folders)).toEqual({
			folders: [{ id: '1800000000000000001', name: 'Research' }, { id: '1800000000000000002', name: 'Recipes' }],
			next: null,
		});
		expect(parseFolders({})).toEqual({ folders: [], next: null });
	});

	it('takes the author\'s own run around the focal post from TweetDetail', () => {
		expect(parseThread(fixture.thread, '1002').map((t) => t.id)).toEqual(['1000', '1002', '1003', '1004']);
		expect(parseThread(fixture.thread, '424242')).toEqual([]);
	});

	it('reads the user id from twid and the names from a features error', () => {
		expect(parseTwid('u%3D4242')).toBe('4242');
		expect(parseTwid('"u=77"')).toBe('77');
		expect(parseTwid(null)).toBeNull();
		expect(missingFeatures('{"errors":[{"message":"The following features cannot be null: a_one, b_two"}]}')).toEqual(['a_one', 'b_two']);
		expect(missingFeatures('{"errors":[{"message":"Bad request"}]}')).toEqual([]);
	});
});

describe('runXSync', () => {
	it('does nothing while the switch is off', async () => {
		const { deps, fetchFn } = makeDeps({ route: xRoute({}), cookie });
		await runXSync(deps, 'sync');
		expect(fetchFn.calls).toEqual([]);
	});

	it('no ct0 cookie: signed out, no call to X', async () => {
		const { deps, fetchFn, store } = makeDeps({ route: xRoute({}), store: enabled(), cookie: async () => null });
		const r = await runXSync(deps, 'sync');
		expect(r.stopped).toBe('signed-out');
		expect(r.message).toBe('Sign in to X in this browser');
		expect(fetchFn.calls).toEqual([]);
		expect(store.data['sync:x'].signedOut).toBe(true);
	});

	it('no cookie reader at all counts as signed out', async () => {
		const { deps } = makeDeps({ route: xRoute({}), store: enabled() });
		expect((await runXSync(deps, 'sync')).stopped).toBe('signed-out');
	});

	it('first run sends each bookmark with its text, using the bundle\'s queryId, bearer and ct0', async () => {
		const seen: Array<{ url: string; init: any }> = [];
		const route = xRoute({
			BookmarkFoldersSlice: noFolders,
			Bookmarks: (vars, url, init) => {
				seen.push({ url, init });
				return { json: vars.cursor ? timelineJson([], 'end') : fixture.bookmarks };
			},
		});
		const { deps, sent, store } = makeDeps({ route, store: enabled({ options: { threads: false } }), cookie });
		const r = await runXSync(deps, 'sync');
		expect(r).toEqual({ sent: 4, stopped: null, message: null, threadsMissed: 0 });
		expect(sent.map((s) => s.id)).toEqual(['1001', '1002', '1006', '1007']);
		expect(sent[0]).toEqual({ id: '1001', url: 'https://x.com/example_writer/status/1001', text: 'Example Writer (@example_writer)\n\nNotes on reading & writing' });
		const first = seen[0];
		expect(first.url.startsWith('https://x.com/i/api/graphql/bmFixQ1/Bookmarks?')).toBe(true);
		expect(varsOf(first.url)).toEqual({ count: 100, includePromotedContent: false });
		expect(JSON.parse(new URL(first.url).searchParams.get('features')!)).toEqual({ graphql_timeline_v2_bookmark_timeline: true, verified_phone_label_enabled: false, fixture_new_switch: true });
		expect(first.init.credentials).toBe('include');
		expect(first.init.headers).toMatchObject({ authorization: `Bearer ${fixture.bearer}`, 'x-csrf-token': 'csrf-test', 'x-twitter-active-user': 'yes', 'x-twitter-auth-type': 'OAuth2Session' });
		expect(varsOf(seen[1].url).cursor).toBe('CURSOR_BOTTOM_1');
		expect(store.data['sync:x'].cursors.bookmarks).toEqual({ older: null, exhausted: true, started: true });
	});

	it('bundle unreachable: built-in queryId, bearer and features, and no folders', async () => {
		let url = '';
		const { deps, sent, fetchFn } = makeDeps({
			route: xRoute({ Bookmarks: (vars, u) => { url ||= u; return { json: timelineJson(vars.cursor ? [] : [tweet('1')], 'c1') }; } }, { bundle: false }),
			store: enabled(), cookie,
		});
		const r = await runXSync(deps, 'sync');
		expect(r.stopped).toBeNull();
		expect(sent.map((s) => s.id)).toEqual(['1']);
		expect(url.startsWith(`https://x.com/i/api/graphql/${X_FALLBACK_QUERY_IDS.Bookmarks}/Bookmarks?`)).toBe(true);
		expect(JSON.parse(new URL(url).searchParams.get('features')!)).toEqual(buildFeatures(null));
		expect(opCalls(fetchFn.calls, 'BookmarkFoldersSlice')).toEqual([]);
	});

	it('folder lists run first and tag their posts; a post in a folder is not sent again from bookmarks', async () => {
		const posts: SyncPost[] = [];
		const folderIds: Record<string, string[]> = { '1800000000000000001': ['2001', '2002'], '1800000000000000002': ['2003'] };
		const route = xRoute({
			BookmarkFoldersSlice: () => ({ json: fixture.folders }),
			BookmarkFolderTimeline: (vars) => paged(folderIds[vars.bookmark_collection_id], 'folder')(vars, ''),
			Bookmarks: paged(['2002', '2004', '2001']),
		});
		const { deps, store } = makeDeps({ route, store: enabled(), cookie, send: async (p) => { posts.push(p); return { ok: true, status: 200 }; } });
		const r = await runXSync(deps, 'sync');
		expect(r.stopped).toBeNull();
		expect(posts.map((p) => [p.id, p.tags])).toEqual([['2001', ['Research']], ['2002', ['Research']], ['2003', ['Recipes']], ['2004', undefined]]);
		expect(Object.keys(store.data['sync:x'].cursors)).toEqual(['folder:1800000000000000001', 'folder:1800000000000000002', 'bookmarks']);
	});

	it('a folder list that fails is skipped, not a stopped run', async () => {
		const route = xRoute({ BookmarkFoldersSlice: () => ({ status: 500 }), Bookmarks: paged(['1', '2']) });
		const { deps, sent, fetchFn } = makeDeps({ route, store: enabled(), cookie });
		const r = await runXSync(deps, 'sync');
		expect(r.stopped).toBeNull();
		expect(sent.map((s) => s.id)).toEqual(['1', '2']);
		expect(opCalls(fetchFn.calls, 'BookmarkFolderTimeline')).toEqual([]);
	});

	it('a signed-out answer to the folder list still stops the run', async () => {
		const route = xRoute({ BookmarkFoldersSlice: () => ({ status: 401 }), Bookmarks: paged(['1']) });
		const { deps, sent } = makeDeps({ route, store: enabled(), cookie });
		expect((await runXSync(deps, 'sync')).stopped).toBe('signed-out');
		expect(sent).toEqual([]);
	});

	it('likes are read only when the option is on, for the user in twid', async () => {
		const ops = { BookmarkFoldersSlice: noFolders, Bookmarks: paged(['1']), Likes: paged(['7', '8'], 'likes') };
		const off = makeDeps({ route: xRoute(ops), store: enabled(), cookie });
		await runXSync(off.deps, 'sync');
		expect(opCalls(off.fetchFn.calls, 'Likes')).toEqual([]);
		expect(off.sent.map((s) => s.id)).toEqual(['1']);

		const on = makeDeps({ route: xRoute(ops), store: enabled({ options: { likes: true } }), cookie });
		const r = await runXSync(on.deps, 'sync');
		expect(r.stopped).toBeNull();
		expect(on.sent.map((s) => s.id)).toEqual(['1', '7', '8']);
		const likes = opCalls(on.fetchFn.calls, 'Likes');
		expect(likes[0].startsWith('https://x.com/i/api/graphql/lkFixQ2/Likes?')).toBe(true);
		expect(varsOf(likes[0])).toEqual({ userId: '4242', count: 100, includePromotedContent: false });
		expect(Object.keys(on.store.data['sync:x'].cursors)).toEqual(['bookmarks', 'likes']);
	});

	it('likes on but no twid cookie: signed out', async () => {
		const { deps } = makeDeps({
			route: xRoute({}), store: enabled({ options: { likes: true } }),
			cookie: async (_u, name) => (name === 'ct0' ? 'csrf-test' : null),
		});
		expect((await runXSync(deps, 'sync')).stopped).toBe('signed-out');
	});

	it('an empty page ends paging although X still sends a bottom cursor', async () => {
		const { deps, fetchFn, sent, store } = makeDeps({ route: xRoute({ BookmarkFoldersSlice: noFolders, Bookmarks: paged(ids(100, 50)) }), store: enabled(), cookie });
		await runXSync(deps, 'sync');
		expect(sent).toHaveLength(50);
		expect(opCalls(fetchFn.calls, 'Bookmarks').map((u) => varsOf(u).cursor)).toEqual([undefined, 'c1']);
		expect(store.data['sync:x'].cursors.bookmarks.exhausted).toBe(true);
	});

	it('a bookmarked post in a self-thread is sent as the whole thread, under its own link', async () => {
		const route = xRoute({
			BookmarkFoldersSlice: noFolders,
			Bookmarks: (vars) => ({ json: vars.cursor ? timelineJson([], 'end') : fixture.bookmarks }),
			TweetDetail: () => ({ json: fixture.thread }),
		});
		const { deps, sent, fetchFn, sleeps } = makeDeps({ route, store: enabled(), cookie });
		const r = await runXSync(deps, 'sync');
		expect(r.threadsMissed).toBe(0);
		const detail = opCalls(fetchFn.calls, 'TweetDetail');
		expect(detail).toHaveLength(1);
		expect(detail[0].startsWith('https://x.com/i/api/graphql/tdFixQ5/TweetDetail?')).toBe(true);
		expect(varsOf(detail[0])).toMatchObject({ focalTweetId: '1002', includePromotedContent: false, withV2Timeline: true });
		expect(sleeps).toContain(X_THREAD_GAP_MS);
		const thread = sent.find((s) => s.id === '1002')!;
		expect(thread.url).toBe('https://x.com/example_writer/status/1002');
		expect(thread.text).toBe([
			'Example Writer (@example_writer)',
			'My answer starts here',
			'A long post that goes past the limit.\n\nSecond paragraph with a link https://example.org/long',
			'Part three',
			'Part four, the end',
		].join('\n\n'));
	});

	it('threads off: no TweetDetail call', async () => {
		const route = xRoute({ BookmarkFoldersSlice: noFolders, Bookmarks: (vars) => ({ json: vars.cursor ? timelineJson([], 'e') : fixture.bookmarks }), TweetDetail: () => ({ json: fixture.thread }) });
		const { deps, fetchFn } = makeDeps({ route, store: enabled({ options: { threads: false } }), cookie });
		await runXSync(deps, 'sync');
		expect(opCalls(fetchFn.calls, 'TweetDetail')).toEqual([]);
	});

	it('TweetDetail 404 sends the single post and counts the miss', async () => {
		const route = xRoute({ BookmarkFoldersSlice: noFolders, Bookmarks: (vars) => ({ json: vars.cursor ? timelineJson([], 'e') : fixture.bookmarks }), TweetDetail: () => ({ status: 404 }) });
		const { deps, sent } = makeDeps({ route, store: enabled(), cookie });
		const r = await runXSync(deps, 'sync');
		expect(r.stopped).toBeNull();
		expect(r.sent).toBe(4);
		expect(r.threadsMissed).toBe(1);
		expect(sent.find((s) => s.id === '1002')!.text).toBe('Example Writer (@example_writer)\n\nA long post that goes past the limit.\n\nSecond paragraph with a link https://example.org/long');
	});

	it('the resend for pictures does not count as threads missed (READ-632)', async () => {
		const route = xRoute({ BookmarkFoldersSlice: noFolders, Bookmarks: (vars) => ({ json: vars.cursor ? timelineJson([], 'e') : fixture.bookmarks }), TweetDetail: () => ({ status: 404 }) });
		const first = makeDeps({ route, store: enabled(), cookie });
		await runXSync(first.deps, 'sync');
		delete (first.store as any).data['sync:x'].picturesResent;
		const { deps, fetchFn } = makeDeps({ route, store: first.store, cookie });
		const r = await runXSync(deps, 'sync');
		expect(opCalls(fetchFn.calls, 'TweetDetail').length).toBeGreaterThan(0);
		expect(r.threadsMissed).toBe(0);
	});

	it('after 2 thread failures in a row, no more TweetDetail calls this run', async () => {
		const flagged = ['31', '32', '33'].map((id) => tweet(id, { conversation_id_str: '30', in_reply_to_user_id_str: '9' }));
		const route = xRoute({
			BookmarkFoldersSlice: noFolders,
			Bookmarks: (vars) => ({ json: timelineJson(vars.cursor ? [] : flagged, 'c1') }),
			TweetDetail: () => ({ status: 500 }),
		});
		const { deps, sent, fetchFn } = makeDeps({ route, store: enabled(), cookie });
		const r = await runXSync(deps, 'sync');
		expect(sent.map((s) => s.id)).toEqual(['31', '32', '33']);
		expect(opCalls(fetchFn.calls, 'TweetDetail')).toHaveLength(2);
		expect(r.threadsMissed).toBe(3);
	});

	it('stops on 429 with a plain message', async () => {
		const { deps, store } = makeDeps({ route: xRoute({ BookmarkFoldersSlice: noFolders, Bookmarks: () => ({ status: 429 }) }), store: enabled(), cookie });
		const r = await runXSync(deps, 'sync');
		expect(r.stopped).toBe('rate-limited');
		expect(r.message).toBe('X asked us to slow down. Try again later.');
		expect(store.data['sync:x'].lastError).toBe(r.message);
	});

	it('a 200 with errors and no data stops with X\'s message', async () => {
		const route = xRoute({ BookmarkFoldersSlice: noFolders, Bookmarks: () => ({ json: { errors: [{ message: 'Something went wrong' }] } }) });
		const { deps } = makeDeps({ route, store: enabled(), cookie });
		const r = await runXSync(deps, 'sync');
		expect(r.stopped).toBe('error');
		expect(r.message).toBe('Something went wrong');
	});

	it('a 400 naming missing features is retried once with them set to false', async () => {
		const missing = '{"errors":[{"message":"The following features cannot be null: rweb_video_screen_enabled, brand_new_switch","code":336}]}';
		const featureSets: any[] = [];
		const route = xRoute({
			BookmarkFoldersSlice: noFolders,
			Bookmarks: (vars, url) => {
				const f = JSON.parse(new URL(url).searchParams.get('features')!);
				featureSets.push(f);
				if (!('brand_new_switch' in f)) return { status: 400, text: missing };
				return { json: timelineJson(vars.cursor ? [] : [tweet('1')], 'c1') };
			},
		});
		const { deps, sent } = makeDeps({ route, store: enabled(), cookie });
		const r = await runXSync(deps, 'sync');
		expect(r.stopped).toBeNull();
		expect(sent.map((s) => s.id)).toEqual(['1']);
		// First call, its one retry, then the next page already carries the added names.
		expect(featureSets).toHaveLength(3);
		expect(featureSets[1]).toMatchObject({ rweb_video_screen_enabled: false, brand_new_switch: false });
		expect(featureSets[2]).toMatchObject({ brand_new_switch: false });
	});

	it('a second 400 after the features retry stops the run', async () => {
		const missing = '{"errors":[{"message":"The following features cannot be null: brand_new_switch"}]}';
		const route = xRoute({ BookmarkFoldersSlice: noFolders, Bookmarks: () => ({ status: 400, text: missing }) });
		const { deps, fetchFn } = makeDeps({ route, store: enabled(), cookie });
		const r = await runXSync(deps, 'sync');
		expect(r.stopped).toBe('error');
		expect(r.message).toBe('X answered 400');
		expect(opCalls(fetchFn.calls, 'Bookmarks')).toHaveLength(2);
	});

	it('is the x service', () => {
		expect(xSource().service).toBe('x');
	});
});
