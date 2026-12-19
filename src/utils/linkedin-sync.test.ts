import { describe, it, expect } from 'vitest';
import { linkedinSaved as fixture } from './fixtures/linkedin-saved';
import { LINKEDIN_CHANGED_MESSAGE, LINKEDIN_PAGE_DELAY_MS, LINKEDIN_QUERY_ID, parseCursor, parseSavedPosts, runLinkedinSync, savedUrl } from './linkedin-sync';
import { emptyState } from './sync-core';
import { LIST_STOP_AFTER_KNOWN } from './sync-list';
import { makeDeps, memoryStore, type Route } from './sync-test-helpers';

const enabled = (extra: any = {}) => memoryStore({ 'sync:linkedin': { ...emptyState(), enabled: true, ...extra } });
const cookie = async () => '"ajax:123456"';

const entity = (i: number) => ({
	item: { entityResult: { trackingUrn: `urn:li:activity:${i}`, title: { text: 'Au' }, primarySubtitle: { text: 'Hd' }, summary: { text: `post ${i}` } } },
});

// `total` saved posts, newest first, ids 0..total-1. Pages follow the start in the URL.
function liRoute(total: number, opts: { status?: number; json?: any } = {}): Route {
	return (url) => {
		if (opts.status) return { status: opts.status };
		if (opts.json !== undefined) return { json: opts.json };
		const start = Number(url.match(/start:(\d+)/)?.[1] ?? 0);
		const count = Number(url.match(/count:(\d+)/)?.[1] ?? 50);
		const items = [];
		for (let i = start; i < Math.min(total, start + count); i++) items.push(entity(i));
		return {
			json: {
				data: {
					searchDashClustersByAll: {
						paging: { start, count: items.length, total },
						metadata: { totalResultCount: total, paginationToken: 'tk' + start },
						elements: [{ items }],
					},
				},
			},
		};
	};
}

describe('LinkedIn parsers', () => {
	it('maps the probed shape to posts with text, built permalinks and a next cursor', () => {
		const page = parseSavedPosts(fixture);
		expect(page.posts).toHaveLength(3);
		expect(page.posts[0]).toEqual({
			id: '7000000000000000001',
			url: 'https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000001/',
			title: 'Ada Example: First line of the post',
			siteName: 'LinkedIn',
			text: 'Ada Example, Engineer at Example Co\n\nFirst line of the post\nSecond line with more detail.',
		});
		// The next start counts the items that came back (3), not the 50 asked for.
		expect(page.next).toBe('3|tok-abc_123=');
	});

	it('sends a post with no summary as a link only', () => {
		const p = parseSavedPosts(fixture).posts[1];
		expect(p.text).toBeUndefined();
		expect(p.title).toBe('Post by Ben Sample');
	});

	it('keeps the whole urn as id for a non-activity post, and drops other urns', () => {
		const p = parseSavedPosts(fixture).posts[2];
		expect(p.id).toBe('urn:li:ugcPost:7000000000000000003');
		expect(p.url).toBe('https://www.linkedin.com/feed/update/urn:li:ugcPost:7000000000000000003/');
		expect(p.text).toBe('Cy Placeholder\n\nA post under another kind of urn.');
		const other = { data: { searchDashClustersByAll: { elements: [{ items: [{ item: { entityResult: { trackingUrn: 'urn:li:fsd_profile:9' } } }] }] } } };
		expect(parseSavedPosts(other).posts).toEqual([]);
	});

	it('drops the author prefix when the title would pass 120 characters', () => {
		const long = 'x'.repeat(115);
		const json = { data: { searchDashClustersByAll: { elements: [{ items: [{ item: { entityResult: { trackingUrn: 'urn:li:activity:1', title: { text: 'Author' }, summary: { text: long } } } }] }] } } };
		expect(parseSavedPosts(json).posts[0].title).toBe(long);
	});

	it('ends the list on no items, no token, or start + items reaching the total', () => {
		const make = (items: number, token: string | undefined, total: number) => ({
			data: { searchDashClustersByAll: { paging: { total }, metadata: { paginationToken: token }, elements: [{ items: Array.from({ length: items }, (_, i) => entity(i)) }] } },
		});
		expect(parseSavedPosts(make(0, 't', 100)).next).toBeNull();
		expect(parseSavedPosts(make(5, undefined, 100)).next).toBeNull();
		expect(parseSavedPosts(make(5, 't', 55), 50).next).toBeNull();
		expect(parseSavedPosts(make(5, 't', 100), 50).next).toBe('55|t');
		expect(parseSavedPosts({}).next).toBeNull();
	});

	it('reads our cursor defensively', () => {
		expect(parseCursor(null)).toEqual({ start: 0, token: null });
		expect(parseCursor('50|abc=')).toEqual({ start: 50, token: 'abc=' });
		expect(parseCursor('nonsense')).toEqual({ start: 0, token: null });
		expect(parseCursor('x|abc')).toEqual({ start: 0, token: null });
		expect(parseCursor('-5|abc')).toEqual({ start: 0, token: null });
	});
});

describe('savedUrl', () => {
	it('keeps the tuple syntax unencoded', () => {
		expect(savedUrl(0, 50, null)).toBe(
			`https://www.linkedin.com/voyager/api/graphql?variables=(start:0,count:50,query:(flagshipSearchIntent:SEARCH_MY_ITEMS_SAVED_POSTS))&queryId=${LINKEDIN_QUERY_ID}`,
		);
	});
	it('adds the pagination token after the query, encoding only the token', () => {
		const url = savedUrl(50, 50, 'a+b=');
		expect(url).toContain('variables=(start:50,count:50,query:(flagshipSearchIntent:SEARCH_MY_ITEMS_SAVED_POSTS),paginationToken:a%2Bb%3D)&queryId=');
		expect(url).not.toContain('%28');
	});
});

describe('runLinkedinSync', () => {
	it('does nothing while the switch is off', async () => {
		const { deps, fetchFn } = makeDeps({ route: liRoute(5), cookie });
		await runLinkedinSync(deps, 'sync');
		expect(fetchFn.calls).toEqual([]);
	});

	it('stops as signed out when the cookie is missing, without calling LinkedIn', async () => {
		const none = makeDeps({ route: liRoute(5), store: enabled() });
		const r = await runLinkedinSync(none.deps, 'sync');
		expect(r.stopped).toBe('signed-out');
		expect(r.message).toBe('Sign in to LinkedIn in this browser');
		expect(none.fetchFn.calls).toEqual([]);
		expect(none.store.data['sync:linkedin'].signedOut).toBe(true);
		const empty = makeDeps({ route: liRoute(5), store: enabled(), cookie: async () => '""' });
		expect((await runLinkedinSync(empty.deps, 'sync')).stopped).toBe('signed-out');
	});

	it('sends the cookie unquoted as the csrf-token header, with credentials', async () => {
		const inits: Array<RequestInit | undefined> = [];
		const route: Route = (url, init) => { inits.push(init); return liRoute(2)(url, init); };
		const { deps } = makeDeps({ route, store: enabled(), cookie });
		await runLinkedinSync(deps, 'sync');
		expect(inits[0]?.credentials).toBe('include');
		expect((inits[0]?.headers as Record<string, string>)['csrf-token']).toBe('ajax:123456');
	});

	it('first sync takes 100 over two pages, with start and token on the second, 4 s apart, text sent', async () => {
		const { deps, store, sent, sleeps, fetchFn } = makeDeps({ route: liRoute(120), store: enabled(), cookie });
		const r = await runLinkedinSync(deps, 'sync');
		expect(r.stopped).toBeNull();
		expect(r.sent).toBe(100);
		expect(fetchFn.calls).toHaveLength(2);
		expect(fetchFn.calls[0]).toContain('variables=(start:0,count:50,query:');
		expect(fetchFn.calls[0]).not.toContain('paginationToken');
		expect(fetchFn.calls[1]).toContain('variables=(start:50,count:50,query:(flagshipSearchIntent:SEARCH_MY_ITEMS_SAVED_POSTS),paginationToken:tk0)');
		expect(sleeps.filter((s) => s === LINKEDIN_PAGE_DELAY_MS)).toHaveLength(1);
		expect(sent[0]).toEqual({ id: '0', url: 'https://www.linkedin.com/feed/update/urn:li:activity:0/', text: 'Au, Hd\n\npost 0' });
		const st = store.data['sync:linkedin'];
		expect(st.knownIds).toHaveLength(100);
		expect(st.cursors.saved.older).toBe('100|tk50');
		expect(st.cursors.saved.exhausted).toBe(false);
	});

	it('says the clipper needs an update when LinkedIn answers 400', async () => {
		const { deps, store } = makeDeps({ route: liRoute(5, { status: 400 }), store: enabled(), cookie });
		const r = await runLinkedinSync(deps, 'sync');
		expect(r.stopped).toBe('error');
		expect(r.message).toBe(LINKEDIN_CHANGED_MESSAGE);
		expect(store.data['sync:linkedin'].lastError).toBe(LINKEDIN_CHANGED_MESSAGE);
	});

	it('says the same for a 200 without the data', async () => {
		const { deps } = makeDeps({ route: liRoute(5, { json: { data: {} } }), store: enabled(), cookie });
		expect((await runLinkedinSync(deps, 'sync')).message).toBe(LINKEDIN_CHANGED_MESSAGE);
	});

	it('treats a non-JSON answer as signed out', async () => {
		const { deps } = makeDeps({ route: () => ({ text: '<html>login</html>' }), store: enabled(), cookie });
		expect((await runLinkedinSync(deps, 'sync')).stopped).toBe('signed-out');
	});

	it('maps 429 to rate-limited and 401 to signed out', async () => {
		const slow = makeDeps({ route: liRoute(5, { status: 429 }), store: enabled(), cookie });
		const r = await runLinkedinSync(slow.deps, 'sync');
		expect(r.stopped).toBe('rate-limited');
		expect(r.message).toMatch(/slow down/);
		const out = makeDeps({ route: liRoute(5, { status: 401 }), store: enabled(), cookie });
		expect((await runLinkedinSync(out.deps, 'sync')).stopped).toBe('signed-out');
	});

	it('a later sync sends what is new and stops after 3 known in a row', async () => {
		const known = ['2', '3', '4'];
		expect(known).toHaveLength(LIST_STOP_AFTER_KNOWN);
		const store = enabled({ knownIds: known, picturesResent: true, cursors: { saved: { older: null, exhausted: false, started: true } } });
		const { deps, sent, fetchFn } = makeDeps({ route: liRoute(120), store, cookie });
		const r = await runLinkedinSync(deps, 'sync');
		expect(r.sent).toBe(2);
		expect(sent.map((s) => s.id)).toEqual(['0', '1']);
		expect(fetchFn.calls).toHaveLength(1);
	});
});
