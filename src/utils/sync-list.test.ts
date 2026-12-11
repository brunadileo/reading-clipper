import { describe, it, expect } from 'vitest';
import { emptyState, type SyncPost } from './sync-core';
import { LIST_FIRST_RUN_POSTS, SyncStop, checkListStatus, runListSync, titleFrom, type ListSource, type SyncList } from './sync-list';
import { makeDeps, memoryStore } from './sync-test-helpers';

const KEY = 'sync:reddit';
const enabled = (extra: any = {}) => memoryStore({ [KEY]: { ...emptyState(), enabled: true, ...extra } });
const post = (id: string, extra: Partial<SyncPost> = {}): SyncPost => ({ id, url: `https://example.com/${id}`, title: id, siteName: 'Test', text: `text ${id}`, ...extra });

// A list of `total` posts, `size` a page, newest first; the cursor is the next index.
function listOf(key: string, ids: string[], size = 10, extra: Partial<SyncPost> = {}): SyncList & { cursors: Array<string | null> } {
	const cursors: Array<string | null> = [];
	return {
		key,
		cursors,
		async fetchPage(cursor) {
			cursors.push(cursor);
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(ids.length, start + size);
			return { posts: ids.slice(start, end).map((id) => post(id, extra)), next: end < ids.length ? String(end) : null };
		},
	};
}
const ids = (n: number, prefix = 'p') => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
const source = (lists: SyncList[], extra: Partial<ListSource> = {}): ListSource => ({ service: 'reddit', lists: async () => lists, ...extra });

describe('runListSync', () => {
	it('does nothing while the switch is off', async () => {
		const list = listOf('saved', ids(5));
		const { deps, sent } = makeDeps({ route: () => undefined });
		const r = await runListSync(deps, source([list]), 'sync');
		expect(r.sent).toBe(0);
		expect(sent).toEqual([]);
		expect(list.cursors).toEqual([]);
	});

	it('first run takes the newest 100 with their text and keeps the place for Load older', async () => {
		const list = listOf('saved', ids(250));
		const { deps, store, sent } = makeDeps({ route: () => undefined, store: enabled() });
		const r = await runListSync(deps, source([list]), 'sync');
		expect(r).toEqual({ sent: LIST_FIRST_RUN_POSTS, stopped: null, message: null });
		expect(sent[0]).toEqual({ id: 'p0', url: 'https://example.com/p0', text: 'text p0' });
		const st = store.data[KEY];
		expect(st.cursors.saved).toEqual({ older: '100', exhausted: false, started: true });
		expect(st.olderExhausted).toBe(false);
		expect(st.lastResult).toBe('100 saved');
		expect(st.running).toBe(false);
	});

	it('a list first read when its posts are already in stops after looking at 100, sending nothing', async () => {
		const all = ids(250);
		const list = listOf('folder:1', all);
		const { deps, store, sent } = makeDeps({ route: () => undefined, store: enabled({ knownIds: all }) });
		const r = await runListSync(deps, source([list]), 'sync');
		expect(r.sent).toBe(0);
		expect(sent).toEqual([]);
		expect(list.cursors.length).toBe(10);
		expect(store.data[KEY].cursors['folder:1']).toEqual({ older: '100', exhausted: false, started: true });
	});

	it('Load older continues from the stored place and marks the end', async () => {
		const all = ids(130);
		const first = makeDeps({ route: () => undefined, store: enabled() });
		await runListSync(first.deps, source([listOf('saved', all)]), 'sync');
		const list = listOf('saved', all);
		const { deps, store, sent } = makeDeps({ route: () => undefined, store: first.store });
		const r = await runListSync(deps, source([list]), 'older');
		expect(list.cursors[0]).toBe('100');
		expect(r.sent).toBe(30);
		expect(sent.map((s) => s.id)).toEqual(all.slice(100));
		expect(store.data[KEY].cursors.saved.exhausted).toBe(true);
		expect(store.data[KEY].olderExhausted).toBe(true);
	});

	it('a later sync sends only the new posts and stops after 3 known in a row', async () => {
		const known = ids(40);
		const all = ['n0', 'n1', ...known];
		const list = listOf('saved', all);
		const { deps, sent } = makeDeps({ route: () => undefined, store: enabled({ knownIds: known, lastSuccess: 5, cursors: { saved: { older: null, exhausted: true, started: true } } }) });
		const r = await runListSync(deps, source([list]), 'sync');
		expect(sent.map((s) => s.id)).toEqual(['n0', 'n1']);
		expect(r.sent).toBe(2);
		expect(list.cursors).toEqual([null]);
	});

	// A page fetch that fails once, on its nth call (1 = the first page).
	const failingOn = (list: SyncList, nth: number): SyncList => {
		let calls = 0;
		return { key: list.key, async fetchPage(cursor) { if (++calls === nth) throw new Error('network'); return list.fetchPage(cursor); } };
	};

	it('a first run that fails after page 1 is picked up from page 2 by the next sync', async () => {
		const all = ids(25);
		const first = makeDeps({ route: () => undefined, store: enabled() });
		const r1 = await runListSync(first.deps, source([failingOn(listOf('saved', all), 2)]), 'sync');
		expect(r1.sent).toBe(10);
		expect(r1.stopped).toBe('error');
		expect(first.store.data[KEY].cursors.saved.resumes).toEqual([{ cursor: '10', mode: 'first' }]);

		const list = listOf('saved', all);
		const second = makeDeps({ route: () => undefined, store: first.store });
		const r2 = await runListSync(second.deps, source([list]), 'sync');
		// Page 1 is all known (3 in a row stop), then the owed page 2 is read.
		expect(list.cursors).toEqual([null, '10']);
		expect(second.sent.map((s) => s.id)).toEqual(all.slice(10));
		expect(r2).toEqual({ sent: 15, stopped: null, message: null });
		const cursor = second.store.data[KEY].cursors.saved;
		expect(cursor.resumes).toBeUndefined();
		expect(cursor).toEqual({ older: null, exhausted: true, started: true });
		expect(second.store.data[KEY].olderExhausted).toBe(true);
	});

	it('a later sync that fails after sending a page goes on past the break next time, and keeps the new posts it sent', async () => {
		const known = ids(30, 'k');
		const fresh = ids(12, 'n');
		const store = enabled({ knownIds: known, lastSuccess: 5, cursors: { saved: { older: null, exhausted: true, started: true } } });
		const first = makeDeps({ route: () => undefined, store });
		const r1 = await runListSync(first.deps, source([failingOn(listOf('saved', [...fresh, ...known], 5), 3)]), 'sync');
		expect(r1.sent).toBe(5 + 5);
		expect(r1.stopped).toBe('error');
		expect(first.store.data[KEY].cursors.saved.resumes).toEqual([{ cursor: '10', mode: 'sync' }]);

		const second = makeDeps({ route: () => undefined, store: first.store });
		const r2 = await runListSync(second.deps, source([listOf('saved', [...fresh, ...known], 5)]), 'sync');
		expect(second.sent.map((s) => s.id)).toEqual(['n10', 'n11']);
		expect(r2.stopped).toBeNull();
		expect(second.store.data[KEY].cursors.saved.resumes).toBeUndefined();
	});

	it('a read that fails again keeps its place and a clean run afterwards leaves nothing owed', async () => {
		const all = ids(35);
		const a = makeDeps({ route: () => undefined, store: enabled() });
		await runListSync(a.deps, source([failingOn(listOf('saved', all), 2)]), 'sync');
		// Second run: page 1 (known), then page 2 is sent, then page 3 fails.
		const b = makeDeps({ route: () => undefined, store: a.store });
		await runListSync(b.deps, source([failingOn(listOf('saved', all), 3)]), 'sync');
		expect(b.sent.map((s) => s.id)).toEqual(all.slice(10, 20));
		expect(a.store.data[KEY].cursors.saved.resumes).toEqual([{ cursor: '20', mode: 'first' }]);
		const c = makeDeps({ route: () => undefined, store: a.store });
		const r3 = await runListSync(c.deps, source([listOf('saved', all)]), 'sync');
		expect(c.sent.map((s) => s.id)).toEqual(all.slice(20));
		expect(r3.stopped).toBeNull();
		expect(a.store.data[KEY].cursors.saved.resumes).toBeUndefined();
	});

	it('a post in a tagged list is sent once with its tag; the list of everything does not stop on it', async () => {
		const folder = listOf('folder:1', ['a', 'b', 'c'], 10, { tags: ['AI'] });
		const everything = listOf('all', ['a', 'b', 'c', 'd']);
		const tags: Record<string, string[] | undefined> = {};
		const { deps } = makeDeps({ route: () => undefined, store: enabled() });
		deps.send = async (p) => { tags[p.id] = p.tags; return { ok: true, status: 200 }; };
		// Both lists have run before, so the "3 known" rule is live.
		const st = await deps.store.get(KEY);
		st.cursors = { 'folder:1': { older: null, exhausted: true, started: true }, all: { older: null, exhausted: true, started: true } };
		await deps.store.set(KEY, st);
		const r = await runListSync(deps, source([folder, everything]), 'sync');
		expect(r.sent).toBe(4);
		expect(tags).toEqual({ a: ['AI'], b: ['AI'], c: ['AI'], d: undefined });
	});

	it('finishPost runs before the send and its text is what goes out', async () => {
		const { deps, sent } = makeDeps({ route: () => undefined, store: enabled() });
		await runListSync(deps, source([listOf('saved', ['a'])], { finishPost: async (_d, p) => ({ ...p, text: 'whole thread' }) }), 'sync');
		expect(sent).toEqual([{ id: 'a', url: 'https://example.com/a', text: 'whole thread' }]);
	});

	it('a stop keeps what was sent and words the row', async () => {
		let calls = 0;
		const list: SyncList = {
			key: 'saved',
			async fetchPage() {
				if (calls++ === 0) return { posts: [post('a'), post('b')], next: '2' };
				throw new SyncStop('rate-limited', 'Slow down.');
			},
		};
		const { deps, store, sent } = makeDeps({ route: () => undefined, store: enabled() });
		const r = await runListSync(deps, source([list]), 'sync');
		expect(r).toEqual({ sent: 2, stopped: 'rate-limited', message: 'Slow down.' });
		expect(sent).toHaveLength(2);
		expect(store.data[KEY].knownIds).toEqual(['a', 'b']);
		expect(store.data[KEY].lastError).toBe('Slow down.');
		// Started after one page: the next sync is a normal one and Load older goes on from page 2.
		expect(store.data[KEY].cursors.saved).toEqual({ older: '2', exhausted: false, started: true });
	});

	it('signed out is a state, not an error', async () => {
		const { deps, store } = makeDeps({ route: () => undefined, store: enabled() });
		const r = await runListSync(deps, { service: 'reddit', lists: async () => { throw new SyncStop('signed-out', 'Sign in'); } }, 'sync');
		expect(r.stopped).toBe('signed-out');
		expect(store.data[KEY].signedOut).toBe(true);
		expect(store.data[KEY].lastError).toBeNull();
	});

	it('a refused token stops the run', async () => {
		const { deps, store } = makeDeps({ route: () => undefined, store: enabled(), sends: [{ ok: false, status: 401 }] });
		const r = await runListSync(deps, source([listOf('saved', ids(3))]), 'sync');
		expect(r.stopped).toBe('token');
		expect(r.sent).toBe(0);
		expect(store.data[KEY].knownIds).toEqual([]);
	});
});

describe('list helpers', () => {
	it('maps HTTP statuses to stops', () => {
		expect(() => checkListStatus(200, 'X')).not.toThrow();
		expect(() => checkListStatus(401, 'X')).toThrow('Sign in to X in this browser');
		expect(() => checkListStatus(429, 'X')).toThrow(/slow down/);
		expect(() => checkListStatus(500, 'X')).toThrow('X answered 500');
	});
	it('cuts a title on whole characters and falls back when there is no text', () => {
		expect(titleFrom('first line\nsecond', 'fallback')).toBe('first line');
		expect(titleFrom('', 'fallback')).toBe('fallback');
		expect(titleFrom('a'.repeat(119) + '\u{1F600}tail', 'f')).toBe('a'.repeat(119) + '\u{1F600}');
	});
});
