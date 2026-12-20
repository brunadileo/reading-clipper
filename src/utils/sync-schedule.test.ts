import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { JOB_GRACE_MS, JOB_LIMIT_MS } from './job-limit';
import { memoryStore } from './sync-test-helpers';
import {
	intervalMinutes, isDue, isOwnPageSender, isRunning, manualOnly, nextDueAt, loadSchedule, saveSchedule, runSequence, describeScheduleStatus,
	JOB_ORDER, JOB_PAUSE_MS, PENDING_WAKE_KEY, SCHEDULE_KEY, markPendingWake, BEAT_KEY, BEAT_STALE_MS, CUT_OFF, loadBeat, FREQUENCY_LABELS, DEFAULT_FREQUENCY, type SyncJob, type SyncFrequency,
} from './sync-schedule';

const HOUR = 3_600_000;

function harness(initial: Record<string, any> = {}) {
	const store = memoryStore(initial);
	let t = 10_000_000;
	const sleeps: number[] = [];
	const beats: string[] = [];
	const deps = {
		store, now: () => t, sleep: async (ms: number) => { sleeps.push(ms); t += ms; },
		startBeating: async () => {
			beats.push('start');
			await store.set(BEAT_KEY, { since: t, at: t });
			return () => { beats.push('stop'); };
		},
	};
	return { store, deps, sleeps, beats, status: async () => describeScheduleStatus(await loadSchedule(store), await loadBeat(store), t), advance: (ms: number) => { t += ms; }, now: () => t };
}

function job(id: string, log: string[], over: Partial<SyncJob> & { fail?: boolean } = {}): SyncJob {
	return {
		id,
		name: id,
		enabled: over.enabled ?? (async () => true),
		run: over.run ?? (async () => {
			log.push(`start:${id}`);
			await Promise.resolve();
			if (over.fail) { log.push(`fail:${id}`); throw new Error(`${id} broke`); }
			log.push(`end:${id}`);
			return 'ok';
		}),
	};
}

describe('frequency to interval', () => {
	it('maps the four schedules and never goes under one hour', () => {
		expect(intervalMinutes('hourly')).toBe(60);
		expect(intervalMinutes('every3h')).toBe(180);
		expect(intervalMinutes('twiceDaily')).toBe(720);
		expect(intervalMinutes('daily')).toBe(1440);
		for (const f of Object.keys(FREQUENCY_LABELS) as SyncFrequency[]) {
			const m = intervalMinutes(f);
			if (m !== null) expect(m).toBeGreaterThanOrEqual(60);
		}
	});
	it('defaults to every hour', () => {
		expect(DEFAULT_FREQUENCY).toBe('hourly');
	});
	it('"Only when I press Sync now" never schedules', () => {
		expect(intervalMinutes('manual')).toBeNull();
		expect(nextDueAt('manual', null, 5)).toBeNull();
		expect(isDue('manual', null, 1e15)).toBe(false);
		expect(isDue('manual', 0, 1e15)).toBe(false);
	});
});

describe('catch-up rule', () => {
	it('is due when a full interval has passed since the last run started', () => {
		expect(isDue('hourly', 0, HOUR)).toBe(true);
		expect(isDue('hourly', 0, HOUR - 1)).toBe(false);
		expect(isDue('twiceDaily', 0, 11 * HOUR)).toBe(false);
		expect(isDue('twiceDaily', 0, 12 * HOUR)).toBe(true);
	});
	it('a run that never happened is due', () => {
		expect(isDue('daily', null, 5)).toBe(true);
	});
	it('startup and idle triggers run once when due, then not again inside the interval', async () => {
		const h = harness({ [SCHEDULE_KEY]: { frequency: 'every3h', lastRunAt: 10_000_000 - 4 * HOUR } });
		const log: string[] = [];
		const first = await runSequence([job('a', log)], h.deps, 'startup');
		expect(first.skipped).toBeNull();
		expect(log).toEqual(['start:a', 'end:a']);
		const second = await runSequence([job('a', log)], h.deps, 'idle');
		expect(second.skipped).toBe('not-due');
		h.advance(2 * HOUR);
		expect((await runSequence([job('a', log)], h.deps, 'idle')).skipped).toBe('not-due');
		h.advance(HOUR + 1000);
		expect((await runSequence([job('a', log)], h.deps, 'idle')).skipped).toBeNull();
	});
	it('stores lastRunAt when a run starts', async () => {
		const h = harness();
		await runSequence([job('a', [])], h.deps, 'now');
		expect((await loadSchedule(h.store)).lastRunAt).toBe(10_000_000);
	});
	it('Sync now runs at once even inside the interval', async () => {
		const h = harness({ [SCHEDULE_KEY]: { frequency: 'daily', lastRunAt: 10_000_000 - 1000 } });
		const log: string[] = [];
		expect((await runSequence([job('a', log)], h.deps, 'now')).skipped).toBeNull();
		expect(log).toContain('end:a');
	});
	it('manual frequency ignores alarm, startup and idle', async () => {
		const h = harness({ [SCHEDULE_KEY]: { frequency: 'manual', lastRunAt: null } });
		const log: string[] = [];
		for (const trig of ['alarm', 'startup', 'idle'] as const) {
			expect((await runSequence([job('a', log)], h.deps, trig)).skipped).toBe('manual');
		}
		expect(log).toEqual([]);
	});
});

describe('sequence', () => {
	it('runs strictly one after the other, in the given order, with a pause between', async () => {
		const h = harness();
		const log: string[] = [];
		await runSequence([job('finish', log), job('substack', log), job('instagram', log)], h.deps, 'now');
		expect(log).toEqual(['start:finish', 'end:finish', 'start:substack', 'end:substack', 'start:instagram', 'end:instagram']);
		expect(h.sleeps).toEqual([JOB_PAUSE_MS, JOB_PAUSE_MS]);
	});
	it('one failure never skips the later jobs', async () => {
		const h = harness();
		const log: string[] = [];
		const res = await runSequence([job('finish', log, { fail: true }), job('substack', log), job('instagram', log, { fail: true })], h.deps, 'now');
		expect(log).toEqual(['start:finish', 'fail:finish', 'start:substack', 'end:substack', 'start:instagram', 'fail:instagram']);
		expect(res.ran.map((r) => r.ok)).toEqual([false, true, false]);
		const state = await loadSchedule(h.store);
		expect(state.running).toBe(false);
		expect(state.lastSummary).toContain('finish: failed, finish broke');
	});
	it('skips disabled services and numbers the steps among the enabled ones', async () => {
		const h = harness();
		const log: string[] = [];
		const steps: string[] = [];
		const watch = (id: string): SyncJob => job(id, log, {
			run: async () => { steps.push(await h.status()); log.push(id); return 'ok'; },
		});
		const off = job('substack', log, { enabled: async () => false });
		await runSequence([watch('finish'), off, watch('instagram')], h.deps, 'now');
		expect(log).toEqual(['finish', 'instagram']);
		expect(steps).toEqual(['1 of 2: finish', '2 of 2: instagram']);
	});
	it('nothing enabled means nothing runs and no clock is recorded', async () => {
		const h = harness();
		const res = await runSequence([job('a', [], { enabled: async () => false })], h.deps, 'now');
		expect(res.skipped).toBe('nothing-to-run');
		expect((await loadSchedule(h.store)).lastRunAt).toBeNull();
	});
	it('Load older and web Finish now leave the schedule clock alone', async () => {
		const h = harness();
		await runSequence([job('a', [])], h.deps, 'finish-now', { recordRun: false });
		expect((await loadSchedule(h.store)).lastRunAt).toBeNull();
	});
});

describe('five jobs with Medium and YouTube (READ-38, READ-36)', () => {
	const names: Record<string, string> = { substack: 'Substack', instagram: 'Instagram', medium: 'Medium', finish: 'Finish waiting articles', youtube: 'YouTube' };
	const four = (h: ReturnType<typeof harness>, log: string[], steps: string[], over: Record<string, Partial<SyncJob> & { fail?: boolean }> = {}): SyncJob[] =>
		// The five jobs of READ-38 and READ-36; the social networks of READ-581 come after them.
		JOB_ORDER.slice(0, 5).map((id) => ({
			...job(id, log, over[id] ?? {}),
			name: names[id],
			run: over[id]?.fail
				? async () => { log.push(`fail:${id}`); throw new Error('refused'); }
				: async () => { steps.push(await h.status()); log.push(id); return 'ok'; },
		}));

	it('runs Medium before finish, then YouTube, then the social networks', () => {
		expect(JOB_ORDER).toEqual(['substack', 'instagram', 'medium', 'finish', 'youtube', 'reddit', 'x', 'threads', 'linkedin', 'tiktok']);
	});
	it('shows "5 of 5: YouTube" and never overlaps the others', async () => {
		const h = harness();
		const log: string[] = [];
		const steps: string[] = [];
		await runSequence(four(h, log, steps), h.deps, 'now');
		expect(log).toEqual(['substack', 'instagram', 'medium', 'finish', 'youtube']);
		expect(steps).toEqual(['1 of 5: Substack', '2 of 5: Instagram', '3 of 5: Medium', '4 of 5: Finish waiting articles', '5 of 5: YouTube']);
		expect(h.sleeps).toEqual([JOB_PAUSE_MS, JOB_PAUSE_MS, JOB_PAUSE_MS, JOB_PAUSE_MS]);
	});
	it('a failing YouTube job is recorded and does not stop a job that comes after it', async () => {
		const h = harness();
		const log: string[] = [];
		const later = job('extra', log);
		const jobs = [...four(h, log, [], { youtube: { fail: true } }), later];
		const res = await runSequence(jobs, h.deps, 'now');
		expect(log).toEqual(['substack', 'instagram', 'medium', 'finish', 'fail:youtube', 'start:extra', 'end:extra']);
		expect(res.ran.map((r) => r.ok)).toEqual([true, true, true, true, false, true]);
		expect((await loadSchedule(h.store)).lastSummary).toContain('YouTube: failed, refused');
	});
	it('a failing job before YouTube does not skip it', async () => {
		const h = harness();
		const log: string[] = [];
		await runSequence(four(h, log, [], { finish: { fail: true } }), h.deps, 'now');
		expect(log[log.length - 1]).toBe('youtube');
	});
	it('YouTube alone: step 1 of 1, and it follows the shared floor like the others', async () => {
		const h = harness();
		const log: string[] = [];
		const only = four(h, log, []).map((j) => ({ ...j, enabled: async () => j.id === 'youtube' }));
		expect((await runSequence(only, h.deps, 'alarm')).ran.map((r) => r.id)).toEqual(['youtube']);
		// Inside the interval a scheduled trigger does nothing.
		expect((await runSequence(only, h.deps, 'idle')).skipped).toBe('not-due');
	});
});

describe('Medium job (button-only, READ-36)', () => {
	// The order buildJobs uses: substack, instagram, medium, finish, youtube.
	const jobs = (manual: boolean, log: string[], over: { mediumFails?: boolean; mediumOn?: boolean } = {}): SyncJob[] => [
		job('substack', log),
		job('instagram', log),
		job('medium', log, { enabled: manualOnly(manual, async () => over.mediumOn ?? true), fail: over.mediumFails }),
		job('finish', log),
		job('youtube', log),
	];
	it('an alarm, idle or startup run skips Medium', async () => {
		for (const trig of ['alarm', 'idle', 'startup'] as const) {
			const h = harness({ [SCHEDULE_KEY]: { frequency: 'hourly', lastRunAt: null } });
			const log: string[] = [];
			await runSequence(jobs(false, log), h.deps, trig);
			expect(log).toEqual(['start:substack', 'end:substack', 'start:instagram', 'end:instagram', 'start:finish', 'end:finish', 'start:youtube', 'end:youtube']);
		}
	});
	it('Sync now runs Medium after Instagram and before finish', async () => {
		const h = harness();
		const log: string[] = [];
		await runSequence(jobs(true, log), h.deps, 'now');
		expect(log).toEqual(['start:substack', 'end:substack', 'start:instagram', 'end:instagram', 'start:medium', 'end:medium', 'start:finish', 'end:finish', 'start:youtube', 'end:youtube']);
	});
	it('a switch that is off keeps Medium out even on Sync now', async () => {
		const h = harness();
		const log: string[] = [];
		await runSequence(jobs(true, log, { mediumOn: false }), h.deps, 'now');
		expect(log).not.toContain('start:medium');
	});
	it('a failing Medium job does not stop finish', async () => {
		const h = harness();
		const log: string[] = [];
		const res = await runSequence(jobs(true, log, { mediumFails: true }), h.deps, 'now');
		expect(log).toEqual(['start:substack', 'end:substack', 'start:instagram', 'end:instagram', 'start:medium', 'fail:medium', 'start:finish', 'end:finish', 'start:youtube', 'end:youtube']);
		expect(res.ran.map((r) => r.ok)).toEqual([true, true, false, true, true]);
	});
	it('Load older and the row Sync run Medium then finish, and leave the schedule clock alone', async () => {
		const h = harness();
		const log: string[] = [];
		await runSequence([job('medium', log), job('finish', log)], h.deps, 'older', { recordRun: false });
		expect(log).toEqual(['start:medium', 'end:medium', 'start:finish', 'end:finish']);
		expect((await loadSchedule(h.store)).lastRunAt).toBeNull();
	});
});

describe('lock', () => {
	it('a second trigger while running is ignored', async () => {
		const h = harness();
		const log: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>((r) => { release = r; });
		const slow: SyncJob = { id: 'slow', name: 'slow', enabled: async () => true, run: async () => { log.push('slow:start'); await gate; log.push('slow:end'); return 'ok'; } };
		const first = runSequence([slow], h.deps, 'now');
		const second = await runSequence([job('other', log)], h.deps, 'alarm');
		const third = await runSequence([job('other', log)], h.deps, 'now');
		expect(second.skipped).toBe('busy');
		expect(third.skipped).toBe('busy');
		release();
		await first;
		expect(log).toEqual(['slow:start', 'slow:end']);
	});
	it('two triggers arriving in the same tick start only one run', async () => {
		const h = harness();
		const log: string[] = [];
		const [a, b] = await Promise.all([runSequence([job('x', log)], h.deps, 'now'), runSequence([job('x', log)], h.deps, 'now')]);
		expect([a.skipped, b.skipped].filter((x) => x === 'busy')).toHaveLength(1);
		expect([a.skipped, b.skipped]).toContain(null);
		expect(log).toEqual(['start:x', 'end:x']);
	});
	it('a running flag left by a run that died seconds ago holds no trigger back', async () => {
		for (const trigger of ['now', 'older', 'finish-now', 'finish-push', 'alarm', 'startup', 'idle'] as const) {
			const h = harness();
			await saveSchedule(h.store, { ...(await loadSchedule(h.store)), running: true, lastAttemptAt: h.now() - 5000 });
			const log: string[] = [];
			const res = await runSequence([job('x', log)], h.deps, trigger);
			expect(res.skipped).toBeNull();
			expect(log).toEqual(['start:x', 'end:x']);
			expect((await loadSchedule(h.store)).running).toBe(false);
		}
	});
	it('two presses started together with a dead flag stored: the second answers busy (READ-345)', async () => {
		const h = harness();
		await saveSchedule(h.store, { ...(await loadSchedule(h.store)), running: true, lastAttemptAt: h.now() - 60_000 });
		const log: string[] = [];
		const [a, b] = await Promise.all([runSequence([job('x', log)], h.deps, 'now'), runSequence([job('x', log)], h.deps, 'now')]);
		expect([a.skipped, b.skipped].sort()).toEqual(['busy', null]);
		expect(log).toEqual(['start:x', 'end:x']);
	});
	it('releases the lock after a run, so the next trigger works', async () => {
		const h = harness();
		await runSequence([job('x', [])], h.deps, 'now');
		expect((await loadSchedule(h.store)).running).toBe(false);
		expect((await runSequence([job('x', [])], h.deps, 'now')).skipped).toBeNull();
	});
});

describe('status line', () => {
	it('shows the running step, then the last result and time', () => {
		const base = { frequency: 'hourly' as const, lastRunAt: 0, running: true, lastAttemptAt: 1000, step: { index: 2, total: 3, name: 'Substack' }, lastFinishedAt: null, lastSummary: null };
		const beat = { since: 1000, at: 1500 };
		expect(describeScheduleStatus(base, beat, 2000)).toBe('2 of 3: Substack');
		const done = { ...base, running: false, step: null, lastFinishedAt: 0, lastSummary: 'Substack: 2 saved' };
		expect(describeScheduleStatus(done, beat, 5 * 60_000)).toBe('Last sync 5 min ago. Substack: 2 saved');
		expect(describeScheduleStatus({ ...done, lastFinishedAt: null, lastSummary: null }, null, 0)).toBe('No sync yet.');
		expect(describeScheduleStatus(base, beat, beat.at + BEAT_STALE_MS)).toBe(CUT_OFF);
	});
});

describe('stale lock and senders', () => {
	it('a running flag counts while the run that set it gives signs of life', () => {
		const beat = { since: 100, at: 50_000 };
		const set = { running: true, lastAttemptAt: 100 };
		expect(isRunning(set, beat, 50_000 + BEAT_STALE_MS - 1)).toBe(true);
		expect(isRunning(set, beat, 50_000 + BEAT_STALE_MS)).toBe(false);
		expect(isRunning(set, null, 50_000)).toBe(false);
		expect(isRunning({ ...set, running: false }, beat, 50_000)).toBe(false);
		// Set by an earlier run that died; another one is going now.
		expect(isRunning({ ...set, lastAttemptAt: 99 }, beat, 50_000)).toBe(false);
	});
	it('the settings page in a tab is our own page; content scripts and other extensions are not', () => {
		const base = 'chrome-extension://abc/';
		expect(isOwnPageSender({ id: 'abc', url: `${base}settings.html`, tab: { id: 1 } }, 'abc', base)).toBe(true);
		expect(isOwnPageSender({ id: 'abc', url: 'https://lazyreader.app/x', tab: { id: 1 } }, 'abc', base)).toBe(false);
		expect(isOwnPageSender({ id: 'other', url: `${base}settings.html` }, 'abc', base)).toBe(false);
		expect(isOwnPageSender({ id: 'abc' }, 'abc', base)).toBe(false);
	});
});

describe('one-time move to the hourly default (READ-247)', () => {
	it('a saved twiceDaily without defaultV becomes hourly once and is stored', async () => {
		const h = harness({ [SCHEDULE_KEY]: { frequency: 'twiceDaily', lastRunAt: 5 } });
		const s = await loadSchedule(h.store);
		expect(s.frequency).toBe('hourly');
		expect(s.lastRunAt).toBe(5);
		expect(h.store.data[SCHEDULE_KEY]).toMatchObject({ frequency: 'hourly', defaultV: 2 });
	});
	it('a later choice of twiceDaily sticks', async () => {
		const h = harness({ [SCHEDULE_KEY]: { frequency: 'twiceDaily' } });
		const s = await loadSchedule(h.store);
		await saveSchedule(h.store, { ...s, frequency: 'twiceDaily' });
		expect((await loadSchedule(h.store)).frequency).toBe('twiceDaily');
	});
	it('other saved frequencies stay; a fresh install is hourly', async () => {
		expect((await loadSchedule(harness({ [SCHEDULE_KEY]: { frequency: 'daily' } }).store)).frequency).toBe('daily');
		expect((await loadSchedule(harness().store)).frequency).toBe('hourly');
	});
});

describe('pending push wake (READ-247)', () => {
	it('reruns the wake job once when the flag was set during the run, and clears it', async () => {
		const h = harness();
		const log: string[] = [];
		const wake = job('wake', log);
		const main = job('a', log, { run: async () => { await markPendingWake(h.store); log.push('a'); return 'ok'; } });
		await runSequence([main], h.deps, 'now', { wakeJob: wake });
		expect(log).toEqual(['a', 'start:wake', 'end:wake']);
		expect(h.store.data[PENDING_WAKE_KEY]).toBe(false);
		await runSequence([job('a', log)], h.deps, 'now', { wakeJob: wake });
		expect(log.filter((l) => l === 'start:wake').length).toBe(1);
	});
	it('a second trigger while running is busy; the caller marks the wake', async () => {
		const h = harness();
		const log: string[] = [];
		let inner: Awaited<ReturnType<typeof runSequence>> | undefined;
		const wake = job('wake', log);
		const main = job('a', log, { run: async () => {
			inner = await runSequence([wake], h.deps, 'finish-push', { recordRun: false });
			if (inner.skipped === 'busy') await markPendingWake(h.store);
			return 'ok';
		} });
		await runSequence([main], h.deps, 'now', { wakeJob: wake });
		expect(inner?.skipped).toBe('busy');
		expect(log).toEqual(['start:wake', 'end:wake']);
	});
});

describe('a quiet run (the 5 minute check)', () => {
	const failedSync = { frequency: 'hourly', defaultV: 2, lastRunAt: 5, lastFinishedAt: 6, lastSummary: 'Substack: failed, no answer' };
	it('writes nothing to the schedule, so a failed sync stays in the status line', async () => {
		const h = harness({ [SCHEDULE_KEY]: failedSync });
		const log: string[] = [];
		const r = await runSequence([job('finish', log)], h.deps, 'poll', { recordRun: false, quiet: true });
		expect(r.ran).toEqual([{ id: 'finish', ok: true, message: 'ok' }]);
		expect(h.store.data[SCHEDULE_KEY]).toEqual(failedSync);
	});
	it('runs right after a sync that died, and does not make that one look alive', async () => {
		const h = harness({ [SCHEDULE_KEY]: { ...failedSync, running: true, lastAttemptAt: 10_000_000 - 1000, step: { index: 2, total: 6, name: 'Instagram' } } });
		let during = '';
		const check = job('finish', [], { run: async () => { during = await h.status(); return 'ok'; } });
		expect((await runSequence([check], h.deps, 'poll', { quiet: true })).skipped).toBeNull();
		expect(during).toBe(CUT_OFF);
	});
	it('runs under "Only when I press Sync now" too', async () => {
		const h = harness({ [SCHEDULE_KEY]: { ...failedSync, frequency: 'manual' } });
		const log: string[] = [];
		expect((await runSequence([job('finish', log)], h.deps, 'poll', { quiet: true })).skipped).toBeNull();
		expect(log).toEqual(['start:finish', 'end:finish']);
	});
	/** A check that runs until `end` is called. */
	function startCheck(h: ReturnType<typeof harness>, log: string[]) {
		let end = () => {};
		const held = new Promise<void>((resolve) => { end = resolve; });
		const check = job('Finish waiting articles', log, { run: async () => { log.push('check'); await held; return 'ok'; } });
		const done = runSequence([check], h.deps, 'poll', { quiet: true });
		return { done, end };
	}
	const settled = () => new Promise((r) => setTimeout(r, 0));

	for (const press of ['now', 'older', 'finish-now'] as const) {
		it(`a press (${press}) during the check runs when it ends, and shows as a sync until then`, async () => {
			const h = harness({ [SCHEDULE_KEY]: failedSync });
			const log: string[] = [];
			const check = startCheck(h, log);
			await settled();
			const pressed = runSequence([job('sync', log)], h.deps, press);
			await settled();
			expect(log).toEqual(['check']);
			expect(await h.status()).toBe('1 of 1: Finish waiting articles');
			check.end();
			expect((await pressed).ran).toEqual([{ id: 'sync', ok: true, message: 'ok' }]);
			expect(log).toEqual(['check', 'start:sync', 'end:sync']);
			expect(h.store.data[SCHEDULE_KEY]).toMatchObject({ running: false, step: null, lastSummary: 'sync: ok' });
		});
	}
	it('a second press while one waits is told a sync is running', async () => {
		const h = harness();
		const log: string[] = [];
		const check = startCheck(h, log);
		await settled();
		const first = runSequence([job('a', log)], h.deps, 'now');
		expect((await runSequence([job('b', log)], h.deps, 'now')).skipped).toBe('busy');
		check.end();
		expect((await first).skipped).toBeNull();
		expect(log).toEqual(['check', 'start:a', 'end:a']);
	});
	it('a press that then has nothing to run leaves no sync showing', async () => {
		const h = harness({ [SCHEDULE_KEY]: failedSync });
		const log: string[] = [];
		const check = startCheck(h, log);
		await settled();
		const pressed = runSequence([job('off', log, { enabled: async () => false })], h.deps, 'now');
		await settled();
		check.end();
		expect((await pressed).skipped).toBe('nothing-to-run');
		expect(h.store.data[SCHEDULE_KEY]).toMatchObject({ running: false, step: null, lastSummary: failedSync.lastSummary });
	});
	it('a timed sync during the check is refused, and so is the check during a sync', async () => {
		const h = harness();
		const log: string[] = [];
		let during: string | null = null;
		const check = startCheck(h, log);
		await settled();
		expect((await runSequence([job('inner', log)], h.deps, 'alarm')).skipped).toBe('busy');
		check.end();
		await check.done;
		const sync = job('sync', log, { run: async () => {
			during = (await runSequence([job('inner', log)], h.deps, 'poll', { quiet: true })).skipped;
			return 'ok';
		} });
		await runSequence([sync], h.deps, 'now');
		expect(during).toBe('busy');
		expect(log).toEqual(['check']);
	});
});

describe('signs of life', () => {
	it('start before the first job and end with the run, whoever started it and however it ends', async () => {
		for (const trigger of ['now', 'alarm', 'poll'] as const) {
			for (const fail of [false, true]) {
				const h = harness();
				let during: string[] = [];
				const watch = job('a', [], { run: async () => { during = [...h.beats]; if (fail) throw new Error('broke'); return 'ok'; } });
				await runSequence([watch], h.deps, trigger, { quiet: trigger === 'poll' });
				expect([trigger, during]).toEqual([trigger, ['start']]);
				expect(h.beats).toEqual(['start', 'stop']);
			}
		}
	});
	it('a trigger that has nothing to run gives none', async () => {
		const h = harness();
		await runSequence([job('a', [], { enabled: async () => false })], h.deps, 'now');
		expect(h.beats).toEqual([]);
	});
});

describe('a job that hangs', () => {
	beforeEach(() => { vi.useFakeTimers(); });
	afterEach(() => { vi.useRealTimers(); });
	it('is told to stop at the limit, and the next job runs', async () => {
		const h = harness();
		const log: string[] = [];
		const hung = job('hung', log, { run: (stop) => new Promise((_, reject) => { stop.addEventListener('abort', () => reject(stop.reason)); }) });
		const run = runSequence([hung, job('next', log)], h.deps, 'alarm');
		await vi.advanceTimersByTimeAsync(JOB_LIMIT_MS - 1);
		expect(log).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect((await run).ran).toEqual([{ id: 'hung', ok: false, message: expect.stringContaining('20 minutes') }, { id: 'next', ok: true, message: 'ok' }]);
	});
	it('one that does not stop either is left behind, and the lock is free again', async () => {
		const h = harness();
		const log: string[] = [];
		const run = runSequence([job('deaf', log, { run: () => new Promise(() => {}) }), job('next', log)], h.deps, 'now');
		await vi.advanceTimersByTimeAsync(JOB_LIMIT_MS + JOB_GRACE_MS);
		await run;
		expect(log).toEqual(['start:next', 'end:next']);
		expect(h.beats).toEqual(['start', 'stop']);
		expect((await runSequence([job('check', log)], h.deps, 'poll', { quiet: true })).skipped).toBeNull();
	});
});
