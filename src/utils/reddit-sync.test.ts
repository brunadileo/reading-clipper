import { describe, it, expect } from 'vitest';
import { redditSavedAssumed as fixture } from './fixtures/reddit-saved.assumed';
import { REDDIT, parseMe, parseSavedListing, redditSource, runRedditSync } from './reddit-sync';
import { emptyState } from './sync-core';
import { makeDeps, memoryStore, type Route } from './sync-test-helpers';

const enabled = (extra: any = {}) => memoryStore({ 'sync:reddit': { ...emptyState(), enabled: true, ...extra } });
const post = (i: number) => ({
	kind: 't3',
	data: { name: `t3_s${i}`, title: `Post ${i}`, subreddit: 'sub', author: 'au', is_self: true, selftext: `body ${i}`, permalink: `/r/sub/comments/s${i}/post_${i}/` },
});

// `total` saved posts, 100 per page, ids t3_s0..t3_s<total-1>, newest first. Cursors are p1, p2, ...
function redditRoute(total: number, opts: { me?: any; listStatus?: number } = {}): Route {
	return (url) => {
		if (url.includes('/api/me.json')) return opts.me ?? { json: { data: { name: 'reader_test' } } };
		if (url.includes('/user/reader_test/saved.json')) {
			if (opts.listStatus) return { status: opts.listStatus };
			const m = url.match(/after=p(\d+)/);
			const page = m ? Number(m[1]) : 0;
			const children = [];
			for (let i = page * 100; i < Math.min(total, page * 100 + 100); i++) children.push(post(i));
			const more = (page + 1) * 100 < total;
			return { json: { data: { after: more ? `p${page + 1}` : null, children } } };
		}
	};
}

const startedState = { cursors: { saved: { older: null, exhausted: false, started: true } } };

describe('Reddit parsers (assumed shapes)', () => {
	it('reads a self post with its subreddit, author and body', () => {
		const p = parseSavedListing(fixture).posts[0];
		expect(p.id).toBe('t3_self01');
		expect(p.url).toBe('https://www.reddit.com/r/examplesub/comments/self01/a_self_post_title/');
		expect(p.title).toBe('A self post title');
		expect(p.siteName).toBe('Reddit');
		expect(p.text).toBe('r/examplesub, posted by u/example_author\n\nBody of the self post.');
	});
	it('puts the outside link on its own line for a link post', () => {
		const p = parseSavedListing(fixture).posts[1];
		expect(p.id).toBe('t3_link01');
		expect(p.text).toBe('r/othersub, posted by u/other_author\nLink: https://example.com/some-article');
	});
	it('turns a saved comment into a titled item with its body', () => {
		const p = parseSavedListing(fixture).posts[2];
		expect(p.id).toBe('t1_cmt01');
		expect(p.url).toBe('https://www.reddit.com/r/examplesub/comments/self01/a_self_post_title/cmt01/');
		expect(p.title).toBe('Comment by u/commenter on "A self post title"');
		expect(p.text).toBe('r/examplesub, comment by u/commenter\n\nBody of the saved comment.');
	});
	it('skips a child with no name or permalink, and unknown kinds', () => {
		const page = parseSavedListing(fixture);
		expect(page.posts.map((p) => p.id)).toEqual(['t3_self01', 't3_link01', 't1_cmt01']);
		const odd = parseSavedListing({ data: { children: [{ kind: 't5', data: { name: 't5_x', permalink: '/r/x/' } }, { kind: 't3', data: { name: 't3_y', permalink: 'no-slash' } }] } });
		expect(odd.posts).toEqual([]);
	});
	it('reads the next cursor, null at the end', () => {
		expect(parseSavedListing(fixture).next).toBe('t3_link01');
		expect(parseSavedListing({ data: { after: null, children: [] } }).next).toBeNull();
		expect(parseSavedListing({}).next).toBeNull();
	});
	it('cuts a long comment title on whole characters', () => {
		const body = { kind: 't1', data: { name: 't1_a', author: 'u', link_title: '\u{1F600}'.repeat(200), body: 'x', permalink: '/r/a/c/' } };
		const t = parseSavedListing({ data: { children: [body] } }).posts[0].title;
		expect(Array.from(t)).toHaveLength(120);
	});
	it('reads the username from me.json', () => {
		expect(parseMe({ data: { name: 'reader_test' } })).toBe('reader_test');
		expect(parseMe({})).toBeNull();
		expect(parseMe(null)).toBeNull();
	});
});

describe('runRedditSync', () => {
	it('does nothing while the switch is off', async () => {
		const { deps, fetchFn } = makeDeps({ route: redditRoute(5) });
		await runRedditSync(deps, 'sync');
		expect(fetchFn.calls).toEqual([]);
	});

	it('is the reddit service with one list called saved', async () => {
		const src = redditSource();
		expect(src.service).toBe('reddit');
		const { deps } = makeDeps({ route: redditRoute(1) });
		expect((await src.lists(deps)).map((l) => l.key)).toEqual([REDDIT.listKey]);
	});

	it('signed out: no list call, state says signed out', async () => {
		const { deps, fetchFn, store } = makeDeps({ route: redditRoute(5, { me: { json: {} } }), store: enabled() });
		const r = await runRedditSync(deps, 'sync');
		expect(r.stopped).toBe('signed-out');
		expect(r.message).toBe('Sign in to Reddit in this browser');
		expect(fetchFn.calls.some((u) => u.includes('saved.json'))).toBe(false);
		expect(store.data['sync:reddit'].signedOut).toBe(true);
	});

	it('signed out: me.json that is not JSON counts the same', async () => {
		const { deps } = makeDeps({ route: redditRoute(5, { me: { text: '<html>login</html>' } }), store: enabled() });
		const r = await runRedditSync(deps, 'sync');
		expect(r.stopped).toBe('signed-out');
	});

	it('first sync sends the newest 100 with their text and stores the older cursor', async () => {
		const { deps, store, sent } = makeDeps({ route: redditRoute(250), store: enabled() });
		const r = await runRedditSync(deps, 'sync');
		expect(r.stopped).toBeNull();
		expect(r.sent).toBe(100);
		expect(sent[0]).toEqual({ id: 't3_s0', url: 'https://www.reddit.com/r/sub/comments/s0/post_0/', text: 'r/sub, posted by u/au\n\nbody 0' });
		const st = store.data['sync:reddit'];
		expect(st.cursors.saved).toEqual({ older: 'p1', exhausted: false, started: true });
		expect(st.knownIds).toHaveLength(100);
	});

	it('asks for 100 per page and sends cookies without reading them', async () => {
		const seen: Array<{ url: string; init: any }> = [];
		const inner = redditRoute(3);
		const route: Route = (url, init) => { seen.push({ url, init }); return inner(url, init); };
		const { deps } = makeDeps({ route, store: enabled() });
		await runRedditSync(deps, 'sync');
		const list = seen.find((s) => s.url.includes('saved.json'))!;
		expect(list.url).toBe('https://www.reddit.com/user/reader_test/saved.json?limit=100&raw_json=1');
		expect(list.init.credentials).toBe('include');
		expect(list.init.headers.Accept).toBe('application/json');
	});

	it('a later sync stops after 3 known posts in a row', async () => {
		const known = ['t3_s3', 't3_s4', 't3_s5', 't3_s6'];
		const { deps, sent, fetchFn } = makeDeps({ route: redditRoute(250), store: enabled({ ...startedState, knownIds: known, lastSuccess: 5 }) });
		await runRedditSync(deps, 'sync');
		expect(sent.map((s) => s.id)).toEqual(['t3_s0', 't3_s1', 't3_s2']);
		expect(fetchFn.calls.filter((u) => u.includes('saved.json'))).toHaveLength(1);
	});

	it('Load older continues from the stored cursor', async () => {
		const first = makeDeps({ route: redditRoute(130), store: enabled() });
		await runRedditSync(first.deps, 'sync');
		const older = makeDeps({ route: redditRoute(130), store: first.store });
		const r = await runRedditSync(older.deps, 'older');
		expect(r.sent).toBe(30);
		expect(older.fetchFn.calls.filter((u) => u.includes('saved.json'))).toEqual(['https://www.reddit.com/user/reader_test/saved.json?limit=100&raw_json=1&after=p1']);
		const st = older.store.data['sync:reddit'];
		expect(st.cursors.saved.exhausted).toBe(true);
		expect(st.olderExhausted).toBe(true);
	});

	it('stops on 429 with a plain message', async () => {
		const { deps, store } = makeDeps({ route: redditRoute(50, { listStatus: 429 }), store: enabled() });
		const r = await runRedditSync(deps, 'sync');
		expect(r.stopped).toBe('rate-limited');
		expect(r.message).toBe('Reddit asked us to slow down. Try again later.');
		expect(store.data['sync:reddit'].lastError).toBe(r.message);
	});

	it('a rejected Lazy Reader token stops the run', async () => {
		const { deps } = makeDeps({ route: redditRoute(3), store: enabled(), sends: [{ ok: false, status: 401 }] });
		const r = await runRedditSync(deps, 'sync');
		expect(r.stopped).toBe('token');
	});
});
