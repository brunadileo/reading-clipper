import { describe, it, expect } from 'vitest';
import { THREADS_FIXTURE_DOC_ID, THREADS_FIXTURE_FLAGS, THREADS_SCRIPT_OTHER, THREADS_SCRIPT_QUERY, threadsQueryScript, threadsSavedFixture as fixture, threadsSavedHtml } from './fixtures/threads-saved';
import { PAGING_MESSAGE, SIGNED_OUT_MESSAGE, THREADS, bodyHead, findKey, findSavedMedia, pagingVariables, parseQuery, parseSavedMedia, parseScriptUrls, parseTokens, runThreadsSync } from './threads-sync';
import { emptyState } from './sync-core';
import { makeDeps, memoryStore, type Route } from './sync-test-helpers';

const enabled = (extra: any = {}) => memoryStore({ 'sync:threads': { ...emptyState(), enabled: true, ...extra } });

const mkPost = (i: number) => ({
	node: { id: `e${i}`, thread_type: 'thread', thread_items: [{ post: { pk: `p${i}`, code: `C${i}`, user: { username: 'u' }, caption: { text: `post ${i}` } } }] },
});

// `total` saved posts, 10 per page, pk p0..p<total-1>, newest first. Cursors are c1, c2, ...
function media(page: number, total: number) {
	const edges = [];
	for (let i = page * 10; i < Math.min(total, page * 10 + 10); i++) edges.push(mkPost(i));
	const more = (page + 1) * 10 < total;
	return { edges, page_info: { end_cursor: more ? `c${page + 1}` : '', has_next_page: more } };
}

function threadsRoute(total: number, opts: { html?: string; htmlStatus?: number; post?: (init?: RequestInit) => any; script?: () => any } = {}): Route {
	return (url, init) => {
		if (url === THREADS.savedUrl) {
			if (opts.htmlStatus) return { status: opts.htmlStatus };
			return { text: opts.html ?? threadsSavedHtml(media(0, total)) };
		}
		if (url === THREADS_SCRIPT_OTHER) return { text: '__d("Other",[],(function(){}),null);' };
		if (url === THREADS_SCRIPT_QUERY) return opts.script ? opts.script() : { text: threadsQueryScript };
		if (url === THREADS.queryUrl) {
			if (opts.post) return opts.post(init);
			const m = new URLSearchParams(String(init?.body)).get('variables')!.match(/"after":"c(\d+)"/);
			const page = Number(m?.[1] ?? 0);
			return { json: { data: { xdt_text_app_viewer: { saved_media: media(page, total) } } } };
		}
	};
}

const startedState = { cursors: { saved: { older: 'c1', exhausted: false, started: true } } };

describe('Threads parsers', () => {
	it('finds saved_media in the page HTML, wherever it sits in the tree', () => {
		const media = findSavedMedia(threadsSavedHtml());
		expect(media.edges).toHaveLength(5);
		expect(findSavedMedia('<html><script type="application/json">{"a":{"b":[{"saved_media":{"edges":[]}}]}}</script></html>')).toEqual({ edges: [] });
	});
	it('returns null for a login page, broken JSON, or a too deep tree', () => {
		expect(findSavedMedia('<html><body>Log in</body></html>')).toBeNull();
		expect(findSavedMedia('<script type="application/json">saved_media {oops</script>')).toBeNull();
		let deep: any = { saved_media: { edges: [] } };
		for (let i = 0; i < 40; i++) deep = { x: deep };
		expect(findKey(deep, 'saved_media')).toBeNull();
	});
	it('reads the fb_dtsg and lsd tokens', () => {
		expect(parseTokens(threadsSavedHtml())).toEqual({ dtsg: 'dtsg-abc', lsd: 'lsd-xyz' });
		expect(parseTokens('<html></html>')).toEqual({ dtsg: null, lsd: null });
	});
	it('builds a single post with its link, title and text', () => {
		const p = parseSavedMedia(fixture.saved_media).posts[0];
		expect(p).toEqual({
			id: '1001',
			url: 'https://www.threads.com/@alice_example/post/CodeAAA1',
			title: 'First single post',
			siteName: 'Threads',
			text: '@alice_example\n\nFirst single post\nwith a second line',
		});
	});
	it('falls back to a "Thread by" title when there is no caption', () => {
		const p = parseSavedMedia(fixture.saved_media).posts[1];
		expect(p.title).toBe('Thread by @bob_example');
		expect(p.text).toBe('@bob_example');
	});
	it('joins a multi-item thread with a handle on each part', () => {
		const p = parseSavedMedia(fixture.saved_media).posts[2];
		expect(p.id).toBe('1003');
		expect(p.text).toBe('@carol_example\n\n@carol_example: Part one of a thread\n\n@carol_example: Part two of a thread');
	});
	it('adds the quoted post and the link preview', () => {
		const p = parseSavedMedia(fixture.saved_media).posts[3];
		expect(p.text).toBe('@dave_example\n\nQuoting and linking\n\n> @erin_example: The quoted words\n\nLink: https://example.com/an-article');
	});
	it('skips an edge with no pk or no code, and reads the cursor', () => {
		const page = parseSavedMedia(fixture.saved_media);
		expect(page.posts.map((p) => p.id)).toEqual(['1001', '1002', '1003', '1005']);
		expect(page.next).toBe('cursor-2');
	});
	it('falls back to the permalink when the code or user is missing', () => {
		const edge = { node: { thread_items: [{ post: { pk: '9', code: 'X', permalink: 'https://www.threads.com/@z/post/X', caption: { text: 'hi' } } }] } };
		expect(parseSavedMedia({ edges: [edge], page_info: { has_next_page: false } }).posts[0].url).toBe('https://www.threads.com/@z/post/X');
	});
	it('has no next page when has_next_page is false or the cursor is empty', () => {
		expect(parseSavedMedia({ edges: [], page_info: { end_cursor: 'x', has_next_page: false } }).next).toBeNull();
		expect(parseSavedMedia({ edges: [], page_info: { end_cursor: '', has_next_page: true } }).next).toBeNull();
		expect(parseSavedMedia(null)).toEqual({ posts: [], next: null });
	});
});

describe('runThreadsSync', () => {
	it('does nothing while the switch is off', async () => {
		const { deps, fetchFn } = makeDeps({ route: threadsRoute(5) });
		await runThreadsSync(deps, 'sync');
		expect(fetchFn.calls).toEqual([]);
	});

	it('stops as signed out when the page holds no saved posts', async () => {
		const { deps, store, sent } = makeDeps({ route: threadsRoute(5, { html: '<html><body>Log in to Threads</body></html>' }), store: enabled() });
		const r = await runThreadsSync(deps, 'sync');
		expect(r).toMatchObject({ sent: 0, stopped: 'signed-out', message: SIGNED_OUT_MESSAGE });
		expect(sent).toEqual([]);
		expect(store.data['sync:threads'].signedOut).toBe(true);
	});

	it('first sync sends the text, then follows the cursor with a POST carrying the tokens', async () => {
		const posts: RequestInit[] = [];
		const route = threadsRoute(25, {
			post: (init) => {
				posts.push(init!);
				const page = Number(new URLSearchParams(String(init!.body)).get('variables')!.match(/"after":"c(\d+)"/)![1]);
				return { json: { data: { xdt_text_app_viewer: { saved_media: media(page, 25) } } } };
			},
		});
		const { deps, store, sent, fetchFn } = makeDeps({ route, store: enabled() });
		const r = await runThreadsSync(deps, 'sync');
		expect(r.sent).toBe(25);
		expect(sent[0]).toEqual({ id: 'p0', url: 'https://www.threads.com/@u/post/C0', text: '@u\n\npost 0' });
		expect(fetchFn.calls.filter((u) => u === THREADS.savedUrl)).toHaveLength(1);
		expect(posts).toHaveLength(2);
		const body = new URLSearchParams(String(posts[0].body));
		expect(body.get('fb_dtsg')).toBe('dtsg-abc');
		expect(body.get('lsd')).toBe('lsd-xyz');
		// The id and the flag names come from the page's own script; only "logged in" is true.
		expect(body.get('doc_id')).toBe(THREADS_FIXTURE_DOC_ID);
		expect(JSON.parse(body.get('variables')!)).toEqual({
			after: 'c1',
			first: THREADS.pageSize,
			__relay_internal__pv__BarcelonaHasInlineReplyComposerrelayprovider: false,
			__relay_internal__pv__BarcelonaIsLoggedInrelayprovider: true,
			__relay_internal__pv__BarcelonaIsDesktoprelayprovider: false,
		});
		// The scripts are read once for the run, and without cookies.
		expect(fetchFn.calls.filter((u) => u === THREADS_SCRIPT_QUERY)).toHaveLength(1);
		expect(posts[0].method).toBe('POST');
		expect((posts[0].headers as any)['X-IG-App-ID']).toBe(THREADS.appId);
		expect((posts[0].headers as any)['X-FB-LSD']).toBe('lsd-xyz');
		expect(store.data['sync:threads'].cursors.saved).toMatchObject({ exhausted: true, started: true });
	});

	it('keeps what was sent and reports the message when paging fails', async () => {
		// Each failure names its cause in brackets after the message.
		const cases: Array<[() => any, string]> = [
			[() => ({ status: 403 }), 'Threads answered 403'],
			[() => ({ text: '<!DOCTYPE html>\n<html lang="en">  <head>' }), `Threads answered 200 with a page that is not data: "<!DOCTYPE html> <html lang='en'> <head>"`],
			[() => ({ text: 'for (;;);{"__ar":1,"error":1357004,"errorSummary":"Sorry, something went wrong","errorDescription":"Please try again."}' }), 'Threads said: error 1357004 Sorry, something went wrong Please try again.'],
			[() => ({ json: { errors: [{ message: 'A server error missing_required_variable_value occured.' }] } }), 'Threads said: A server error missing_required_variable_value occured.'],
			[() => ({ json: { data: {} } }), `the answer has no saved posts in it: "{'data':{}}"`],
		];
		for (const [post, detail] of cases) {
			const { deps, store, sent } = makeDeps({ route: threadsRoute(25, { post }), store: enabled() });
			const r = await runThreadsSync(deps, 'sync');
			expect(r).toMatchObject({ sent: 10, stopped: 'error', message: `${PAGING_MESSAGE} (${detail})` });
			expect(sent).toHaveLength(10);
			expect(store.data['sync:threads'].lastError).toBe(`${PAGING_MESSAGE} (${detail})`);
			expect(store.data['sync:threads'].knownIds).toHaveLength(10);
		}
	});

	it('sends the paging call from a Threads page when the browser wiring is there', async () => {
		const calls: Array<{ pageUrl: string; url: string; init: any }> = [];
		const pageFetch = async (pageUrl: string, url: string, init: any) => {
			calls.push({ pageUrl, url, init });
			const page = Number(new URLSearchParams(init.body).get('variables')!.match(/"after":"c(\d+)"/)![1]);
			// The answer as Meta may send it, with its prefix.
			return { status: 200, text: `for (;;);${JSON.stringify({ data: { xdt_text_app_viewer: { saved_media: media(page, 25) } } })}` };
		};
		const { deps, fetchFn } = makeDeps({ route: threadsRoute(25), store: enabled(), pageFetch });
		const r = await runThreadsSync(deps, 'sync');
		expect(r).toMatchObject({ sent: 25, stopped: null });
		expect(calls).toHaveLength(2);
		expect(calls[0]).toMatchObject({ pageUrl: THREADS.savedUrl, url: THREADS.queryUrl });
		expect(calls[0].init.method).toBe('POST');
		expect(new URLSearchParams(calls[0].init.body).get('doc_id')).toBe(THREADS_FIXTURE_DOC_ID);
		// The worker itself never posts the query.
		expect(fetchFn.calls).not.toContain(THREADS.queryUrl);
	});

	it('names the cause when the request in the page fails, and hides token-like runs in a body', async () => {
		const failing = makeDeps({ route: threadsRoute(25), store: enabled(), pageFetch: async () => { throw new Error('The page did not answer the request'); } });
		expect((await runThreadsSync(failing.deps, 'sync')).message).toBe(`${PAGING_MESSAGE} (the request in a Threads tab failed: The page did not answer the request)`);
		const blocked = makeDeps({ route: threadsRoute(25), store: enabled(), pageFetch: async () => ({ status: 0, text: 'TypeError: Failed to fetch' }) });
		expect((await runThreadsSync(blocked.deps, 'sync')).message).toBe(`${PAGING_MESSAGE} (the request in a Threads tab failed: TypeError: Failed to fetch)`);
		expect(bodyHead('token  "AbCdEfGhIjKlMnOpQrStUvWxYz012345" end')).toBe("token '[...]' end");
	});

	it('says so when no page script holds the paging query', async () => {
		const { deps, sent } = makeDeps({ route: threadsRoute(25, { script: () => ({ text: '__d("Nothing",[],(function(){}),null);' }) }), store: enabled() });
		const r = await runThreadsSync(deps, 'sync');
		expect(r.sent).toBe(10);
		expect(r.message).toBe(`${PAGING_MESSAGE} (the paging query is in none of the page's scripts, 2 of 2 read)`);
		expect(sent).toHaveLength(10);
	});

	it('reads the script URLs, the query id and the flag names from the page', () => {
		expect(parseScriptUrls(threadsSavedHtml())).toEqual([THREADS_SCRIPT_OTHER, THREADS_SCRIPT_QUERY]);
		expect(parseScriptUrls('<script src="https://evil.example/x.js"></script>')).toEqual([]);
		expect(parseQuery(threadsQueryScript)).toEqual({ docId: THREADS_FIXTURE_DOC_ID, flags: THREADS_FIXTURE_FLAGS });
		expect(parseQuery('__d("Other",[],(function(){}),null);')).toBeNull();
		expect(pagingVariables('c9', [])).toEqual({ after: 'c9', first: THREADS.pageSize });
	});

	it('Load older with a stored cursor reads the tokens from the page first', async () => {
		const { deps, fetchFn, sent } = makeDeps({ route: threadsRoute(25), store: enabled({ ...startedState, knownIds: Array.from({ length: 10 }, (_, i) => `p${i}`) }) });
		const r = await runThreadsSync(deps, 'older');
		expect(r.sent).toBe(15);
		expect(sent[0].id).toBe('p10');
		expect(fetchFn.calls[0]).toBe(THREADS.savedUrl);
		expect(fetchFn.calls.slice(1, 4)).toEqual([THREADS_SCRIPT_OTHER, THREADS_SCRIPT_QUERY, THREADS.queryUrl]);
		expect(fetchFn.calls.filter((u) => u === THREADS.savedUrl)).toHaveLength(1);
	});

	it('Load older stops with the paging message when the page has no tokens', async () => {
		const { deps, sent } = makeDeps({ route: threadsRoute(25, { html: '<html></html>' }), store: enabled(startedState) });
		const r = await runThreadsSync(deps, 'older');
		expect(r).toMatchObject({ sent: 0, stopped: 'error', message: `${PAGING_MESSAGE} (no page tokens)` });
		expect(sent).toEqual([]);
	});

	it('a 429 on the page stops as rate limited', async () => {
		const { deps, sent, store } = makeDeps({ route: threadsRoute(5, { htmlStatus: 429 }), store: enabled() });
		const r = await runThreadsSync(deps, 'sync');
		expect(r).toMatchObject({ sent: 0, stopped: 'rate-limited' });
		expect(r.message).toMatch(/Threads asked us to slow down/);
		expect(sent).toEqual([]);
		expect(store.data['sync:threads'].lastError).toMatch(/slow down/);
	});

	it('a 429 on a paging call keeps its own reason', async () => {
		const { deps } = makeDeps({ route: threadsRoute(25, { post: () => ({ status: 429 }) }), store: enabled() });
		const r = await runThreadsSync(deps, 'sync');
		expect(r).toMatchObject({ sent: 10, stopped: 'rate-limited' });
	});
});
