import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The seam: runSequence is replaced by a recorder, and the service runners by spies,
// so runOne's choice of jobs, order, options and run kinds can be read directly.
const calls: string[] = [];
const seq: { jobs: any[]; trigger: string; opts: any }[] = [];

vi.mock('./sync-schedule', async (orig) => ({
	...(await orig<typeof import('./sync-schedule')>()),
	runSequence: vi.fn(async (jobs: any[], _deps: unknown, trigger: string, opts: any) => {
		seq.push({ jobs, trigger, opts });
		return { skipped: answer, ran: [] };
	}),
}));
vi.mock('./substack-sync', () => ({ runSubstackSync: vi.fn(async (_d: unknown, kind: string) => { calls.push(`substack:${kind}`); return { sent: 1, failed: 0, stopped: null }; }) }));
vi.mock('./instagram-sync', async (orig) => ({
	...(await orig<typeof import('./instagram-sync')>()),
	runInstagramSync: vi.fn(async (_d: unknown, kind: string) => { calls.push(`instagram:${kind}`); return { sent: 1, stopped: null }; }),
}));
vi.mock('./youtube-sync', async (orig) => ({
	...(await orig<typeof import('./youtube-sync')>()),
	runYoutubeSync: vi.fn(async (_d: unknown, kind: string) => { calls.push(`youtube:${kind}`); return { sent: 1, stopped: null }; }),
}));
vi.mock('./medium-sync', async (orig) => ({
	...(await orig<typeof import('./medium-sync')>()),
	runMediumSync: vi.fn(async (_d: unknown, kind: string) => { calls.push(`medium:${kind}`); return { sent: 1, linkOnly: 0, stopped: null }; }),
}));
// READ-581: the five list networks, each a spy that records its run kind.
const listResult = vi.hoisted(() => (name: string) => vi.fn(async (_d: unknown, kind: string) => { calls.push(`${name}:${kind}`); return { sent: 2, stopped: null, message: null }; }));
vi.mock('./page-fetch', () => ({ pageFetch: vi.fn(), pageRead: vi.fn(), closePageFetchTab: vi.fn(async () => {}) }));
vi.mock('./in-page-deps', () => ({ inPageDeps: () => ({}), cookiesApi: () => undefined, closeInPageTab: vi.fn(async () => {}) }));
vi.mock('./reddit-sync',() => ({ runRedditSync: listResult('reddit') }));
vi.mock('./x-sync', () => ({ runXSync: listResult('x') }));
vi.mock('./threads-sync', () => ({ runThreadsSync: listResult('threads') }));
vi.mock('./linkedin-sync', () => ({ runLinkedinSync: listResult('linkedin') }));
vi.mock('./tiktok-sync', () => ({ runTiktokSync: listResult('tiktok') }));
vi.mock('./medium-runner', () => ({
	closeLeftoverMediumWindow: vi.fn(),
	makeMediumDeps: vi.fn((d: unknown) => d),
	releaseMediumOffscreen: vi.fn(async () => {}),
}));
const listeners: Array<(req: unknown, sender: unknown, send: (r?: any) => void) => unknown> = [];
let ownPage = true;
let finishes = true;
let answer: string | null = null;
const saved: Record<string, unknown> = {};
vi.mock('./browser-polyfill', () => ({
	default: {
		storage: { local: { get: vi.fn(async () => ({ ...saved })), set: vi.fn(async () => {}) } },
		runtime: {
			onMessage: { addListener: (fn: any) => { listeners.push(fn); } },
			onInstalled: { addListener: () => {} },
		},
	},
}));
vi.mock('./finish-support', () => ({ finishSupported: () => finishes }));
vi.mock('./waiting-runner', async (orig) => ({
	...(await orig<typeof import('./waiting-runner')>()),
	ownPageSender: () => ownPage,
	runFinish: vi.fn(async (kind: string) => { calls.push(`finish:${kind}`); return { finished: 0, membersOnly: 0, unreadable: 0 }; }),
}));

import { initSyncRunner, isRowSyncRequest, listLine, POLL_ALARM, runOne, SYNC_ALARM } from './sync-runner';

beforeEach(() => { calls.length = 0; seq.length = 0; ownPage = true; });

describe('runOne(service, "now") (READ-250)', () => {
	for (const service of ['substack', 'instagram', 'youtube', 'medium'] as const) {
		it(`${service}: that service, then finish, one sequence that leaves the clock alone`, async () => {
			await runOne(service, 'now');
			expect(seq).toHaveLength(1);
			expect(seq[0].jobs.map((j) => j.id)).toEqual([service, 'finish']);
			expect(seq[0].opts.recordRun).toBe(false);
			expect(seq[0].trigger).toBe('now');
			for (const j of seq[0].jobs) await j.run();
			const manualKind = service === 'instagram' ? 'sync' : 'manual';
			expect(calls).toEqual([`${service}:${manualKind}`, 'finish:now']);
		});
	}

	it('Medium Load older runs Medium, then finish', async () => {
		await runOne('medium', 'older');
		expect(seq[0].jobs.map((j) => j.id)).toEqual(['medium', 'finish']);
		expect(seq[0].opts.recordRun).toBe(false);
		await seq[0].jobs[0].run();
		expect(calls).toEqual(['medium:older']);
	});
	it('other services Load older still run alone', async () => {
		await runOne('substack', 'older');
		expect(seq[0].jobs.map((j) => j.id)).toEqual(['substack']);
	});
});

describe('row Sync message whitelist (READ-250 choice 4)', () => {
	it('accepts now for all four services', () => {
		for (const service of ['substack', 'instagram', 'youtube', 'medium']) {
			expect(isRowSyncRequest({ action: 'syncRun', service, kind: 'now' })).toBe(true);
		}
	});
	it('rejects finish, unknown services, other kinds and other actions', () => {
		expect(isRowSyncRequest({ action: 'syncRun', service: 'finish', kind: 'now' })).toBe(false);
		expect(isRowSyncRequest({ action: 'syncRun', service: 'twitter', kind: 'now' })).toBe(false);
		expect(isRowSyncRequest({ action: 'syncRun', service: 'medium', kind: 'other' })).toBe(false);
		expect(isRowSyncRequest({ action: 'syncNow', service: 'medium', kind: 'now' })).toBe(false);
	});
});

describe('the five social networks (READ-581)', () => {
	const LIST = ['reddit', 'x', 'threads', 'linkedin', 'tiktok'] as const;
	for (const service of LIST) {
		it(`${service}: its own Sync runs it as a sync, then finish`, async () => {
			await runOne(service, 'now');
			expect(seq[0].jobs.map((j) => j.id)).toEqual([service, 'finish']);
			expect(await seq[0].jobs[0].run()).toBe('2 saved');
			expect(calls).toEqual([`${service}:sync`]);
			expect(isRowSyncRequest({ action: 'syncRun', service, kind: 'now' })).toBe(true);
		});
		it(`${service}: Load older runs it alone as older`, async () => {
			await runOne(service, 'older');
			expect(seq[0].jobs.map((j) => j.id)).toEqual([service]);
			await seq[0].jobs[0].run();
			expect(calls).toEqual([`${service}:older`]);
		});
	}
	it('words a stop, a sign-out and missed threads', () => {
		expect(listLine('X', { sent: 3, stopped: null, message: null })).toBe('3 saved');
		expect(listLine('X', { sent: 3, stopped: null, message: null, threadsMissed: 2 })).toBe('3 saved, 2 without the rest of the thread');
		expect(listLine('Reddit', { sent: 0, stopped: 'signed-out', message: 'Sign in to Reddit in this browser' })).toBe('sign in to Reddit in this browser');
		expect(listLine('TikTok', { sent: 0, stopped: 'error', message: 'TikTok did not answer.' })).toBe('TikTok did not answer.');
		expect(listLine('Threads', { sent: 21, stopped: 'error', message: 'Older saves could not be read.' })).toBe('Older saves could not be read. (21 saved)');
	});
});

describe('message handler (READ-250)', () => {
	const send = (req: unknown) => {
		const reply = vi.fn();
		const handled = listeners[0](req, {}, reply);
		return { handled, reply };
	};
	it('runs a row Sync only for the settings page', async () => {
		initSyncRunner();
		const ok = send({ action: 'syncRun', service: 'youtube', kind: 'now' });
		expect(ok.handled).toBe(true);
		await new Promise((r) => setTimeout(r, 0));
		expect(seq[seq.length - 1].jobs.map((j) => j.id)).toEqual(['youtube', 'finish']);
		const before = seq.length;
		ownPage = false;
		expect(send({ action: 'syncRun', service: 'youtube', kind: 'now' }).handled).toBeUndefined();
		expect(seq.length).toBe(before);
	});
});

describe('the 5 minute check', () => {
	/** chrome.alarms with what it holds, and a way to fire one. */
	function fakeAlarms(existing: string[] = []) {
		const held = new Map<string, any>(existing.map((name) => [name, { name }]));
		let onAlarm: (alarm: { name: string }) => unknown = () => undefined;
		const created: string[] = [];
		vi.stubGlobal('chrome', { alarms: {
			get: async (name: string) => held.get(name),
			clear: async (name: string) => held.delete(name),
			create: (name: string, info: unknown) => { created.push(name); held.set(name, info); },
			onAlarm: { addListener: (fn: typeof onAlarm) => { onAlarm = fn; } },
		} });
		return { held, created, fire: (name: string) => onAlarm({ name }) };
	}
	const settled = () => new Promise((r) => setTimeout(r, 0));
	afterEach(() => { vi.unstubAllGlobals(); finishes = true; answer = null; delete saved.readingToken; });

	it('gets its own alarm every 5 minutes, beside the sync alarm', async () => {
		const a = fakeAlarms();
		initSyncRunner();
		await settled();
		expect(a.held.get(POLL_ALARM)).toEqual({ periodInMinutes: 5 });
		expect(a.held.has(SYNC_ALARM)).toBe(true);
	});
	it('leaves an alarm that is already there alone, so a restart does not push it out', async () => {
		const a = fakeAlarms([POLL_ALARM, SYNC_ALARM]);
		initSyncRunner();
		await settled();
		expect(a.created).toEqual([]);
	});
	it('is not created in a build that cannot finish', async () => {
		finishes = false;
		const a = fakeAlarms();
		initSyncRunner();
		await settled();
		expect(a.created).toEqual([SYNC_ALARM]);
	});
	it('finishes saves beside the syncs: it neither takes their lock nor writes to their schedule', async () => {
		saved.readingToken = 'a-token';
		const a = fakeAlarms([POLL_ALARM, SYNC_ALARM]);
		initSyncRunner();
		await a.fire(POLL_ALARM);
		expect(calls).toEqual(['finish:poll']);
		expect(seq).toEqual([]);
	});
	it('does nothing without a token', async () => {
		const a = fakeAlarms([POLL_ALARM, SYNC_ALARM]);
		initSyncRunner();
		await a.fire(POLL_ALARM);
		expect(calls).toEqual([]);
	});
	it('a sync that comes due during another run tries again a minute later', async () => {
		const a = fakeAlarms([POLL_ALARM, SYNC_ALARM]);
		initSyncRunner();
		await settled();
		// The browser drops a one-time alarm when it fires.
		a.held.delete(SYNC_ALARM);
		answer = 'busy';
		await a.fire(SYNC_ALARM);
		expect(a.held.get(SYNC_ALARM)).toEqual({ delayInMinutes: 1 });
	});
});
