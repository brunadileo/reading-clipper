import { describe, it, expect, vi } from 'vitest';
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

	it('remembers each post as it is sent, so a run that is stopped goes on after the last one', async () => {
		const all = ids(30);
		const first = makeDeps({ route: () => undefined, store: enabled() });
		const send = first.deps.send;
		// The fifth post gets no answer any more, as when the background is gone.
		first.deps.send = (...args) => (first.sent.length >= 4 ? new Promise(() => {}) : send(...args));
		void runListSync(first.deps, source([listOf('saved', all)]), 'sync');
		await vi.waitFor(() => expect(first.store.data[KEY].knownIds).toEqual(all.slice(0, 4)));
		const { deps, sent } = makeDeps({ route: () => undefined, store: first.store });
		await runListSync(deps, source([listOf('saved', all)]), 'sync');
		expect(sent.map((s) => s.id)).toEqual(all.slice(4));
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
		expect(first.store.data[KEY].cursors.saved.resumes).toEqual([{ cursor: '10', mode: 'first', fails: 1 }]);

		const list = listOf('saved', all);
		const second = makeDeps({ route: () => undefined, store: first.store });
		const r2 = await runListSync(second.deps, source([list]), 'sync');
		// Page 1 is all carried over from the failed run (skipped, not counted as known), so the pass reads on
		// through pages 2 and 3; the owed page 2 was reached by it, so it is not fetched a second time.
		expect(list.cursors).toEqual([null, '10', '20']);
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
		expect(first.store.data[KEY].cursors.saved.resumes).toEqual([{ cursor: '10', mode: 'sync', fails: 1 }]);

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
		// The newest-page pass stops at the first read's posts (they count as known); the owed first read sent page 2 and owes page 3.
		expect(a.store.data[KEY].cursors.saved.resumes).toEqual([{ cursor: '20', mode: 'first', fails: 1 }]);
		const c = makeDeps({ route: () => undefined, store: a.store });
		const r3 = await runListSync(c.deps, source([listOf('saved', all)]), 'sync');
		expect(c.sent.map((s) => s.id)).toEqual(all.slice(20));
		expect(r3.stopped).toBeNull();
		expect(a.store.data[KEY].cursors.saved.resumes).toBeUndefined();
	});

	// A list whose page at one cursor always fails (a dead cursor), all other pages work.
	const deadAt = (list: SyncList, dead: string): SyncList => ({
		key: list.key,
		async fetchPage(cursor) { if (cursor === dead) throw new Error('gone'); return list.fetchPage(cursor); },
	});
	const bad = { ok: false, status: 400, error: 'refused' };

	it('Lathe 1: posts sent before a mid-page failure are not mistaken for old ones; all 12 new posts arrive once', async () => {
		const known = ids(30, 'k');
		const fresh = ids(12, 'n');
		const all = [...fresh, ...known];
		const base = enabled({ knownIds: known, lastSuccess: 5, cursors: { saved: { older: null, exhausted: true, started: true } } });
		// Five sends work, the sixth is refused.
		const first = makeDeps({ route: () => undefined, store: base, sends: [{ ok: true }, { ok: true }, { ok: true }, { ok: true }, { ok: true }, bad] });
		const r1 = await runListSync(first.deps, source([listOf('saved', all, 20)]), 'sync');
		expect(r1.stopped).toBe('error');
		expect(r1.sent).toBe(5);
		// Sent by a sync pass of the list 'saved'.
		expect(first.store.data[KEY].unfinished).toEqual(['n0', 'n1', 'n2', 'n3', 'n4'].map((id) => ({ id, list: 'saved', mode: 'sync' })));

		const second = makeDeps({ route: () => undefined, store: first.store });
		const r2 = await runListSync(second.deps, source([listOf('saved', all, 20)]), 'sync');
		expect(r2.stopped).toBeNull();
		expect(second.sent.map((s) => s.id)).toEqual(['n5', 'n6', 'n7', 'n8', 'n9', 'n10', 'n11']);
		expect(second.store.data[KEY].unfinished).toBeUndefined();
	});

	it('Lathe 1: the same with the owed page (12 new, pages of 4, the 6th send is refused)', async () => {
		const known = ids(30, 'k');
		const fresh = ids(12, 'n');
		const all = [...fresh, ...known];
		const base = enabled({ knownIds: known, lastSuccess: 5, cursors: { saved: { older: null, exhausted: true, started: true } } });
		const first = makeDeps({ route: () => undefined, store: base, sends: [{ ok: true }, { ok: true }, { ok: true }, { ok: true }, { ok: true }, bad] });
		await runListSync(first.deps, source([listOf('saved', all, 4)]), 'sync');
		const second = makeDeps({ route: () => undefined, store: first.store });
		const r2 = await runListSync(second.deps, source([listOf('saved', all, 4)]), 'sync');
		expect(r2.stopped).toBeNull();
		const arrived = [...first.sent.slice(0, 5), ...second.sent].map((s) => s.id);
		expect(arrived).toEqual(fresh);
		expect(second.store.data[KEY].cursors.saved.resumes).toBeUndefined();
	});

	it('Lathe 4: a folder sent and then the full list failing on page 1 loses nothing and sends nothing twice', async () => {
		const folder = listOf('folder:1', ['a', 'b', 'c'], 10, { tags: ['AI'] });
		const everything = ['a', 'b', 'c', 'd', 'e'];
		const first = makeDeps({ route: () => undefined, store: enabled() });
		const r1 = await runListSync(first.deps, source([folder, failingOn(listOf('all', everything), 1)]), 'sync');
		expect(r1.stopped).toBe('error');
		expect(first.sent.map((s) => s.id)).toEqual(['a', 'b', 'c']);
		const second = makeDeps({ route: () => undefined, store: first.store });
		const r2 = await runListSync(second.deps, source([listOf('folder:1', ['a', 'b', 'c'], 10, { tags: ['AI'] }), listOf('all', everything)]), 'sync');
		expect(r2.stopped).toBeNull();
		expect(second.sent.map((s) => s.id)).toEqual(['d', 'e']);
		expect(second.store.data[KEY].unfinished).toBeUndefined();
	});

	// A list that answers 429 on its first page (the network slows us down).
	const slowDown = (key: string): SyncList => ({ key, async fetchPage() { throw new SyncStop('rate-limited', 'slow down'); } });

	it('Lathe 1b: first 100 sent, then another list is rate limited: the next sync does not import the rest of a long list', async () => {
		const all = ids(300);
		const first = makeDeps({ route: () => undefined, store: enabled() });
		const r1 = await runListSync(first.deps, source([listOf('saved', all, 25), slowDown('other')]), 'sync');
		expect(r1.stopped).toBe('rate-limited');
		expect(r1.sent).toBe(LIST_FIRST_RUN_POSTS);
		const second = makeDeps({ route: () => undefined, store: first.store });
		const lst = listOf('saved', all, 25);
		const r2 = await runListSync(second.deps, source([lst, listOf('other', ['z0'])]), 'sync');
		expect(r2.stopped).toBeNull();
		// Only the other list's post: the first three of 'saved' were sent by the first pass of the same list, so they count as known.
		expect(second.sent.map((s) => s.id)).toEqual(['z0']);
		expect(lst.cursors).toEqual([null]);
		expect(second.store.data[KEY].unfinished).toBeUndefined();
	});

	it('Lathe 1b: a first run that fails after 60 posts is finished by the next run up to 100 in all, no duplicates', async () => {
		const all = ids(300);
		const first = makeDeps({ route: () => undefined, store: enabled() });
		const r1 = await runListSync(first.deps, source([failingOn(listOf('saved', all, 20), 4)]), 'sync');
		expect(r1.stopped).toBe('error');
		expect(r1.sent).toBe(60);
		const second = makeDeps({ route: () => undefined, store: first.store });
		await runListSync(second.deps, source([listOf('saved', all, 20)]), 'sync');
		const arrived = [...first.sent, ...second.sent].map((s) => s.id);
		expect(arrived).toEqual(all.slice(0, 100));
		expect(new Set(arrived).size).toBe(arrived.length);
	});

	it('Lathe 2b: Load older does not clear what an unfinished sync sent', async () => {
		const all = ids(130);
		const first = makeDeps({ route: () => undefined, store: enabled() });
		await runListSync(first.deps, source([listOf('saved', all, 20)]), 'sync');
		const entries = [{ id: 'x1', list: 'saved', mode: 'sync' }];
		first.store.data[KEY].unfinished = entries;
		const older = makeDeps({ route: () => undefined, store: first.store });
		const r = await runListSync(older.deps, source([listOf('saved', all, 20)]), 'older');
		expect(r.stopped).toBeNull();
		// Still there (Load older's own sends are added to it), not cleared.
		expect(older.store.data[KEY].unfinished).toEqual(expect.arrayContaining(entries));
	});

	it('Lathe 3: a post Lazy Reader refuses is counted and given up after 3 tries; later posts still arrive', async () => {
		const all = ids(5);
		const store = enabled({ knownIds: ['old'], lastSuccess: 5, cursors: { saved: { older: null, exhausted: true, started: true } } });
		const seen: string[] = [];
		let base = makeDeps({ route: () => undefined, store, sends: [{ ok: true }, bad] });
		for (let run = 1; run <= 3; run++) {
			if (run > 1) base = makeDeps({ route: () => undefined, store: base.store, sends: [bad] });
			const r = await runListSync(base.deps, source([listOf('saved', [...all, 'old'])]), 'sync');
			expect(r.stopped).toBe('error');
			expect(base.store.data[KEY].failed.p1).toBe(run);
			seen.push(...base.sent.map((s) => s.id));
		}
		// Given up: the fourth run skips p1 and sends the rest.
		const last = makeDeps({ route: () => undefined, store: base.store });
		const r4 = await runListSync(last.deps, source([listOf('saved', [...all, 'old'])]), 'sync');
		expect(r4.stopped).toBeNull();
		expect(last.sent.map((s) => s.id)).toEqual(['p2', 'p3', 'p4']);
	});

	// A folder holds the newest posts of a 1,000-post list; the run is cut short by a third list. The next sync must not walk the whole list.
	for (const [name, total, inFolder, size] of [['TikTok', 1000, 30, 35], ['X', 1000, 120, 40]] as const) {
		it(`Lathe 1c (${name}): a folder holding the newest ${inFolder} posts, then the full list of ${total}: the next sync sends nothing from it`, async () => {
			const everything = ids(total, 'p');
			const folderIds = everything.slice(0, inFolder);
			const mk = (extra: SyncList[]) => [listOf('folder:1', folderIds, size, { tags: ['AI'] }), listOf('all', everything, size), ...extra];
			const first = makeDeps({ route: () => undefined, store: enabled() });
			const r1 = await runListSync(first.deps, source(mk([slowDown('third')])), 'sync');
			expect(r1.stopped).toBe('rate-limited');
			// The folder's first read (up to 100), then 100 more from the full list; nothing twice.
			expect(first.sent.length).toBe(Math.min(inFolder, LIST_FIRST_RUN_POSTS) + LIST_FIRST_RUN_POSTS);
			expect(new Set(first.sent.map((s) => s.id)).size).toBe(first.sent.length);
			const all2 = listOf('all', everything, size);
			const second = makeDeps({ route: () => undefined, store: first.store });
			const r2 = await runListSync(second.deps, source([listOf('folder:1', folderIds, size, { tags: ['AI'] }), all2, listOf('third', ['z0'])]), 'sync');
			expect(r2.stopped).toBeNull();
			expect(second.sent.map((s) => s.id)).toEqual(['z0']);
			expect(all2.cursors).toEqual([null]);
			expect(second.store.data[KEY].unfinished).toBeUndefined();
		});
	}

	it('Lathe 1d: the full list fails on its page 2 after the folder sent the newest 30: run 2 sends 100, not the whole list', async () => {
		const everything = ids(1000, 'n');
		const folderIds = everything.slice(0, 30);
		const first = makeDeps({ route: () => undefined, store: enabled() });
		const r1 = await runListSync(first.deps, source([listOf('folder', folderIds, 30), failingOn(listOf('favorites', everything, 30), 2)]), 'sync');
		expect(r1.stopped).toBe('error');
		expect(first.sent.length).toBe(30);
		const second = makeDeps({ route: () => undefined, store: first.store });
		const r2 = await runListSync(second.deps, source([listOf('folder', folderIds, 30), listOf('favorites', everything, 30)]), 'sync');
		expect(r2.stopped).toBeNull();
		expect(second.sent.length).toBe(LIST_FIRST_RUN_POSTS);
		const arrived = [...first.sent, ...second.sent].map((s) => s.id);
		expect(new Set(arrived).size).toBe(arrived.length);
		expect(arrived).toEqual(everything.slice(0, 130));
	});

	it('Lathe 3b: only 400, 413 and 422 count against a post', async () => {
		for (const status of [404, 405, 409, 418]) {
			const store = enabled({ knownIds: ['old'], lastSuccess: 5, cursors: { saved: { older: null, exhausted: true, started: true } } });
			const d = makeDeps({ route: () => undefined, store, sends: [{ ok: false, status }] });
			await runListSync(d.deps, source([listOf('saved', ['p0', 'old'])]), 'sync');
			expect(d.store.data[KEY].failed).toEqual({});
		}
		for (const status of [400, 413, 422]) {
			const store = enabled({ knownIds: ['old'], lastSuccess: 5, cursors: { saved: { older: null, exhausted: true, started: true } } });
			const d = makeDeps({ route: () => undefined, store, sends: [{ ok: false, status }] });
			await runListSync(d.deps, source([listOf('saved', ['p0', 'old'])]), 'sync');
			expect(d.store.data[KEY].failed).toEqual({ p0: 1 });
		}
	});

	it('Lathe 3: a 401, a 429 or a 5xx is not counted against the post', async () => {
		for (const refused of [{ ok: false, status: 429 }, { ok: false, status: 503 }, { ok: false }]) {
			const store = enabled({ knownIds: ['old'], lastSuccess: 5, cursors: { saved: { older: null, exhausted: true, started: true } } });
			const d = makeDeps({ route: () => undefined, store, sends: [refused, refused, refused] });
			await runListSync(d.deps, source([listOf('saved', ['p0', 'old'])]), 'sync');
			expect(d.store.data[KEY].failed).toEqual({});
		}
		const t = makeDeps({ route: () => undefined, store: enabled({ knownIds: ['old'], lastSuccess: 5, cursors: { saved: { older: null, exhausted: true, started: true } } }), sends: [{ ok: false, status: 401 }] });
		const r = await runListSync(t.deps, source([listOf('saved', ['p0', 'old'])]), 'sync');
		expect(r.stopped).toBe('token');
		expect(t.store.data[KEY].failed).toEqual({});
	});

	it('Lathe 2: a dead owed page is dropped after 3 runs, and the other lists run every time', async () => {
		const all = ids(25);
		// An earlier run left page 'stale' owed; the list no longer accepts that cursor. Its newest page works.
		const store = enabled({
			knownIds: [...all, 'o0'],
			lastSuccess: 5,
			cursors: {
				saved: { older: 'stale', exhausted: false, started: true, resumes: [{ cursor: 'stale', mode: 'first' }] },
				other: { older: null, exhausted: true, started: true },
			},
		});
		const lists = (extra: string[]) => [deadAt(listOf('saved', all), 'stale'), listOf('other', ['o0', ...extra])];
		const base = makeDeps({ route: () => undefined, store });
		const resumesOf = () => base.store.data[KEY].cursors.saved.resumes;
		const seen: Array<string[]> = [];
		const outcomes: Array<string | null> = [];
		let sentOther = 0;
		for (let run = 1; run <= 4; run++) {
			const d = makeDeps({ route: () => undefined, store: base.store });
			const r = await runListSync(d.deps, source(lists([`x${run}`])), 'sync');
			outcomes.push(r.stopped);
			seen.push(d.sent.map((s) => s.id));
			sentOther += d.sent.filter((s) => s.id.startsWith('x')).length;
			if (run === 1) expect(resumesOf()).toEqual([{ cursor: 'stale', mode: 'first', fails: 1 }]);
			if (run === 2) expect(resumesOf()).toEqual([{ cursor: 'stale', mode: 'first', fails: 2 }]);
			if (run === 3) expect(resumesOf()).toBeUndefined();
		}
		// The dead page is reported for 3 runs, then given up and the 4th run is clean.
		expect(outcomes).toEqual(['error', 'error', 'error', null]);
		// The second list ran in every run, although the first one failed: one new post each.
		expect(seen).toEqual([['x1'], ['x2'], ['x3'], ['x4']]);
		expect(sentOther).toBe(4);
		// Load older keeps its own place.
		expect(base.store.data[KEY].cursors.saved.older).toBe('stale');
	});

	it('Lathe 2: a failing newest page does not count against the owed pages', async () => {
		const all = ids(25);
		const a = makeDeps({ route: () => undefined, store: enabled() });
		await runListSync(a.deps, source([failingOn(listOf('saved', all), 2)]), 'sync');
		for (let i = 0; i < 5; i++) {
			const down = makeDeps({ route: () => undefined, store: a.store });
			const r = await runListSync(down.deps, source([failingOn(listOf('saved', all), 1)]), 'sync');
			expect(r.stopped).toBe('error');
		}
		expect(a.store.data[KEY].cursors.saved.resumes).toEqual([{ cursor: '10', mode: 'first', fails: 1 }]);
	});

	it('Lathe 5: an owed first read does not move Load older back', async () => {
		const all = ids(260);
		// Load older has already gone to page 150; a first read of this list is still owed from 50.
		const store = enabled({
			knownIds: all,
			lastSuccess: 5,
			cursors: { saved: { older: '150', exhausted: false, started: true, resumes: [{ cursor: '50', mode: 'first' }] } },
		});
		const { deps, store: s } = makeDeps({ route: () => undefined, store });
		const r = await runListSync(deps, source([listOf('saved', all, 50)], { firstRunPosts: 60 }), 'sync');
		expect(r.stopped).toBeNull();
		expect(s.data[KEY].cursors.saved).toEqual({ older: '150', exhausted: false, started: true });
	});

	it('Lathe 5: an owed first read does not undo a list that Load older already finished', async () => {
		const all = ids(120);
		const store = enabled({
			knownIds: all,
			lastSuccess: 5,
			cursors: { saved: { older: null, exhausted: true, started: true, resumes: [{ cursor: '40', mode: 'first' }] } },
		});
		const { deps, store: s } = makeDeps({ route: () => undefined, store });
		await runListSync(deps, source([listOf('saved', all, 40)], { firstRunPosts: 50 }), 'sync');
		expect(s.data[KEY].cursors.saved).toEqual({ older: null, exhausted: true, started: true });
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
		// ...and the page it still owes is stored, so the next sync reads it too.
		expect(store.data[KEY].cursors.saved).toEqual({ older: '2', exhausted: false, started: true, resumes: [{ cursor: '2', mode: 'first' }] });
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

describe('the newest saved posts are sent once more for their pictures (READ-632)', () => {
	const pics = { images: ['https://cdn.example/a.jpg'] };
	const all = ids(50);
	const known = (extra: any = {}) => enabled({ knownIds: all, cursors: { saved: { older: null, exhausted: true, started: true } }, ...extra });
	const resend = (lists: SyncList[]) => source(lists, { resendPictures: true });

	it('sends the newest 30 that have pictures, one time only', async () => {
		const posts = listOf('saved', all);
		const list: SyncList = { key: 'saved', fetchPage: async (c) => {
			const page = await posts.fetchPage(c);
			return { ...page, posts: page.posts.map((p) => (p.id === 'p1' ? p : { ...p, ...pics })) };
		} };
		const { deps, store, sent } = makeDeps({ route: () => undefined, store: known() });
		const marks: unknown[] = [];
		const send = deps.send;
		deps.send = async (p, ...rest) => { marks.push(p.resend); return send(p, ...rest); };
		const r = await runListSync(deps, resend([list]), 'sync');
		expect(sent.map((s) => s.id)).toEqual(all.slice(0, 30).filter((id) => id !== 'p1'));
		expect(r).toEqual({ sent: 0, stopped: null, message: null });
		expect(store.data[KEY].picturesResent).toBe(true);
		expect(marks).toEqual(Array(29).fill(true));
		sent.length = 0;
		await runListSync(deps, resend([list]), 'sync');
		expect(sent).toEqual([]);
	});

	it('goes on where it stopped when Lazy Reader does not answer', async () => {
		const list = listOf('saved', all, 10, pics);
		const first = makeDeps({ route: () => undefined, store: known() });
		let calls = 0;
		const send = first.deps.send;
		first.deps.send = async (...a) => (++calls > 5 ? { ok: false, status: 503 } : send(...a));
		const r = await runListSync(first.deps, resend([list]), 'sync');
		expect(r.stopped).toBeNull();
		expect(first.store.data[KEY].picturesResent).toBeUndefined();
		const next = makeDeps({ route: () => undefined, store: first.store });
		await runListSync(next.deps, resend([list]), 'sync');
		expect(next.sent.map((s) => s.id)).toEqual(all.slice(5, 30));
		expect(next.store.data[KEY].picturesResent).toBe(true);
	});

	it('reads the whole list before a folder', async () => {
		const folder = listOf('folder:1', all.slice(20), 10, pics);
		const saved = listOf('saved', all, 10, pics);
		const { deps, sent } = makeDeps({ route: () => undefined, store: known({ cursors: { 'folder:1': { older: null, exhausted: true, started: true }, saved: { older: null, exhausted: true, started: true } } }) });
		await runListSync(deps, resend([folder, saved]), 'sync');
		expect(sent.map((s) => s.id)).toEqual(all.slice(0, 30));
	});

	it('has nothing to send again on a first install, and leaves other networks alone', async () => {
		const fresh = makeDeps({ route: () => undefined, store: enabled() });
		await runListSync(fresh.deps, resend([listOf('saved', ids(5), 10, pics)]), 'sync');
		expect(fresh.sent.length).toBe(5);
		expect(fresh.store.data[KEY].picturesResent).toBe(true);
		const other = makeDeps({ route: () => undefined, store: known() });
		await runListSync(other.deps, source([listOf('saved', all, 10, pics)]), 'sync');
		expect(other.sent).toEqual([]);
	});
});
