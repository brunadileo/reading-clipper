// READ-181 Task 6b (plan choice 26): one user-chosen sync schedule for the
// whole clipper, and the sequencer that runs the jobs strictly one after the
// other. Pure TypeScript with injected storage, clock and sleep, so every rule
// is unit-testable. No browser API is imported here.
import { runLimited } from './job-limit';
import type { SyncStore } from './sync-core';

export type SyncFrequency = 'hourly' | 'every3h' | 'twiceDaily' | 'daily' | 'manual';

export const FREQUENCY_LABELS: Record<SyncFrequency, string> = {
	hourly: 'Every hour',
	every3h: 'Every 3 hours',
	twiceDaily: 'Twice a day',
	daily: 'Once a day',
	manual: 'Only when I press Sync now',
};
// READ-247 choice 11: Every hour is the default now. SCHEDULE_VERSION 2 marks a
// schedule saved after that change, so the one-time move from Twice a day runs once.
export const DEFAULT_FREQUENCY: SyncFrequency = 'hourly';
export const SCHEDULE_VERSION = 2;
// Set when a push wake found the sequence busy; the sequence reruns finish once when it ends.
export const PENDING_WAKE_KEY = 'finish:pendingWake';
export const MIN_INTERVAL_MINUTES = 60;
// The sign of life of the run that is going (run-alive.ts), and when it is too old to be one.
export const BEAT_KEY = 'sync:alive';
export const BEAT_MS = 20_000;
export const BEAT_STALE_MS = 60_000;
export const JOB_PAUSE_MS = 3000;
export const SCHEDULE_KEY = 'sync:schedule';
// The fixed order of the jobs (plan choice 26, READ-38 choice 4). New jobs go after existing ones.
// READ-581: the five social networks run last, each one sending its text with the link.
export const JOB_ORDER = ['substack', 'instagram', 'medium', 'finish', 'youtube', 'reddit', 'x', 'threads', 'linkedin', 'tiktok'] as const;

const MINUTES: Record<Exclude<SyncFrequency, 'manual'>, number> = {
	hourly: 60,
	every3h: 180,
	twiceDaily: 720,
	daily: 1440,
};

export const isFrequency = (v: unknown): v is SyncFrequency =>
	typeof v === 'string' && Object.prototype.hasOwnProperty.call(FREQUENCY_LABELS, v);

/** Minutes between scheduled runs, never under one hour. null = never scheduled. */
export function intervalMinutes(freq: SyncFrequency): number | null {
	if (freq === 'manual') return null;
	return Math.max(MIN_INTERVAL_MINUTES, MINUTES[freq]);
}

/** When the next scheduled run is due. null = never (manual). A run that never happened is due now. */
export function nextDueAt(freq: SyncFrequency, lastRunAt: number | null, now: number): number | null {
	const mins = intervalMinutes(freq);
	if (mins === null) return null;
	if (lastRunAt === null) return now;
	return lastRunAt + mins * 60_000;
}

/** Catch-up and alarm rule: a run is due only when a full interval has passed since the last run started. */
export function isDue(freq: SyncFrequency, lastRunAt: number | null, now: number): boolean {
	const due = nextDueAt(freq, lastRunAt, now);
	return due !== null && now >= due;
}

/**
 * A job that only runs from a button (READ-36 Medium): enabled when the run is
 * manual (Sync now, the row's own Sync) and the service's switch is on. The
 * alarm, idle and startup triggers never reach it.
 */
export const manualOnly = (manual: boolean, isOn: () => Promise<boolean>) => async (): Promise<boolean> => manual && (await isOn());

export type SequenceTrigger = 'alarm' | 'startup' | 'idle' | 'now' | 'older' | 'finish-now' | 'finish-push' | 'poll';

export interface ScheduleState {
	frequency: SyncFrequency;
	// When the last run STARTED. The next one is due a full interval after it.
	lastRunAt: number | null;
	running: boolean;
	lastAttemptAt: number | null;
	// Shown while running: "2 of 3: Substack".
	step: { index: number; total: number; name: string } | null;
	lastFinishedAt: number | null;
	lastSummary: string | null;
	defaultV?: number;
}

export const emptySchedule = (): ScheduleState => ({
	frequency: DEFAULT_FREQUENCY,
	lastRunAt: null,
	running: false,
	lastAttemptAt: null,
	step: null,
	lastFinishedAt: null,
	lastSummary: null,
	defaultV: SCHEDULE_VERSION,
});

export async function loadSchedule(store: SyncStore): Promise<ScheduleState> {
	const saved = await store.get(SCHEDULE_KEY);
	const s = { ...emptySchedule(), ...(saved && typeof saved === 'object' ? saved : {}) };
	if (!isFrequency(s.frequency)) s.frequency = DEFAULT_FREQUENCY;
	// One-time move (READ-247 choice 11): an older saved schedule has no defaultV.
	if (saved && typeof saved === 'object' && (saved as any).defaultV === undefined) {
		if (s.frequency === 'twiceDaily') s.frequency = 'hourly';
		s.defaultV = SCHEDULE_VERSION;
		await store.set(SCHEDULE_KEY, s);
	}
	return s;
}

/** The sign of life of a run: when the run started, and when it last gave one. */
export interface Beat {
	since: number;
	at: number;
}

export const loadBeat = async (store: SyncStore): Promise<Beat | null> => (await store.get(BEAT_KEY)) ?? null;

export const saveSchedule = (store: SyncStore, s: ScheduleState) => store.set(SCHEDULE_KEY, s);

export interface SyncJob {
	id: string;
	name: string;
	enabled: () => Promise<boolean>;
	// Returns a short result line. Throwing counts as this job's failure only.
	// `stop` is aborted when the job has used up its time.
	run: (stop: AbortSignal) => Promise<string>;
}

export interface SequenceDeps {
	store: SyncStore;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
	// Starts the signs of life of a run, and gives back what ends them.
	startBeating?: () => Promise<() => void>;
}

export interface SequenceResult {
	skipped: 'busy' | 'not-due' | 'manual' | 'nothing-to-run' | null;
	ran: Array<{ id: string; ok: boolean; message: string }>;
}

// The lock. The browser has one background at a time, and every run goes through here,
// so this is all it takes. A running flag in storage is only for Settings to show: the
// background can be stopped in the middle of a run, and then the flag stays.
let inFlight = false;

// The 5 minute check that holds the lock: what it runs, and when it lets go.
let runningCheck: { name: string; ended: Promise<void> } | null = null;
// A press waits for that check to end. One is enough: the next finds a sync going, as it would in any other.
let pressWaiting = false;

const isPress = (trigger: SequenceTrigger): boolean => trigger === 'now' || trigger === 'older' || trigger === 'finish-now';

/**
 * A press during the 5 minute check: shown as a running sync from now on, so Settings
 * says what it waits for, and it runs when the check ends.
 */
async function waitForCheck(check: NonNullable<typeof runningCheck>, deps: SequenceDeps): Promise<void> {
	pressWaiting = true;
	try {
		const state = await loadSchedule(deps.store);
		state.running = true;
		state.lastAttemptAt = deps.now();
		state.step = { index: 1, total: 1, name: check.name };
		await saveSchedule(deps.store, state);
	} catch { /* only the status line misses out */ }
	await check.ended;
	pressWaiting = false;
}

/** Nothing runs any more: the stored flag goes, best-effort. */
async function clearRunning(store: SyncStore): Promise<void> {
	try {
		const s = await loadSchedule(store);
		s.running = false;
		s.step = null;
		await saveSchedule(store, s);
	} catch { /* Settings sees that nothing is alive */ }
}

/**
 * Run the enabled jobs strictly in the given order. Scheduled triggers (alarm,
 * startup, idle) run only when a full interval has passed and the frequency is
 * not "manual"; 'now', 'older' and 'finish-now' run at once. A second trigger
 * while a run is going is ignored, except a press during the 5 minute check, which
 * runs right after it. Never throws.
 * A running flag left in storage by a run that died holds nothing back.
 * recordRun false (Load older, web Finish now) leaves the schedule's clock alone.
 * quiet (the 5 minute check) takes the lock and writes nothing to the schedule: its
 * status line is about syncs, and a failed one must not be replaced minutes later.
 * wakeJob: when a push wake arrived during the run (PENDING_WAKE_KEY), it runs
 * once more at the end, so items the run itself parked are not left for the next hour.
 */
export async function runSequence(
	jobs: SyncJob[],
	deps: SequenceDeps,
	trigger: SequenceTrigger,
	opts: { recordRun?: boolean; quiet?: boolean; wakeJob?: SyncJob } = {},
): Promise<SequenceResult> {
	const out: SequenceResult = { skipped: null, ran: [] };
	const waited = !!runningCheck && isPress(trigger) && !pressWaiting;
	if (waited) await waitForCheck(runningCheck!, deps);
	if (inFlight) { out.skipped = 'busy'; return out; }
	inFlight = true;
	let checkEnded = () => {};
	let stopBeating = () => {};
	if (opts.quiet) runningCheck = { name: jobs[0]?.name ?? '', ended: new Promise((resolve) => { checkEnded = resolve; }) };
	try {
		const state = await loadSchedule(deps.store);
		const scheduled = trigger === 'alarm' || trigger === 'startup' || trigger === 'idle';
		const now = deps.now();
		if (scheduled) {
			if (state.frequency === 'manual') { out.skipped = 'manual'; return out; }
			if (!isDue(state.frequency, state.lastRunAt, now)) { out.skipped = 'not-due'; return out; }
		}
		const active: SyncJob[] = [];
		for (const job of jobs) {
			try { if (await job.enabled()) active.push(job); } catch { /* treated as off */ }
		}
		if (active.length === 0) {
			out.skipped = 'nothing-to-run';
			if (waited) await clearRunning(deps.store);
			return out;
		}

		// Before the flag: a flag counts only when it is younger than the run that beats.
		if (deps.startBeating) stopBeating = await deps.startBeating();
		const record = opts.recordRun ?? true;
		const save = async () => { if (!opts.quiet) await saveSchedule(deps.store, state); };
		state.running = true;
		state.lastAttemptAt = deps.now();
		if (record) state.lastRunAt = now;
		state.step = { index: 1, total: active.length, name: active[0].name };
		await save();

		const lines: string[] = [];
		for (let i = 0; i < active.length; i++) {
			const job = active[i];
			if (i > 0) await deps.sleep(JOB_PAUSE_MS);
			state.step = { index: i + 1, total: active.length, name: job.name };
			state.lastAttemptAt = deps.now();
			await save();
			try {
				const message = await runLimited(job.run);
				out.ran.push({ id: job.id, ok: true, message });
				lines.push(`${job.name}: ${message}`);
			} catch (e) {
				const message = e instanceof Error ? e.message : String(e);
				out.ran.push({ id: job.id, ok: false, message });
				lines.push(`${job.name}: failed, ${message}`);
			}
		}
		if (opts.wakeJob && await takePendingWake(deps.store)) {
			if (active.length > 0) await deps.sleep(JOB_PAUSE_MS);
			try {
				const message = await runLimited(opts.wakeJob.run);
				out.ran.push({ id: opts.wakeJob.id, ok: true, message });
				lines.push(`${opts.wakeJob.name}: ${message}`);
			} catch (e) {
				const message = e instanceof Error ? e.message : String(e);
				out.ran.push({ id: opts.wakeJob.id, ok: false, message });
				lines.push(`${opts.wakeJob.name}: failed, ${message}`);
			}
		}
		state.running = false;
		state.step = null;
		state.lastFinishedAt = deps.now();
		state.lastSummary = lines.join('. ');
		await save();
		return out;
	} catch (e) {
		// Storage failed mid-run. The check wrote no flag, so it has none to release.
		if (!opts.quiet) await clearRunning(deps.store);
		return out;
	} finally {
		stopBeating();
		inFlight = false;
		if (opts.quiet) runningCheck = null;
		checkEnded();
	}
}

/** A push wake found the sequence busy: remember it for the end of the run. */
export const markPendingWake = (store: SyncStore) => store.set(PENDING_WAKE_KEY, true);

async function takePendingWake(store: SyncStore): Promise<boolean> {
	try {
		if (!(await store.get(PENDING_WAKE_KEY))) return false;
		await store.set(PENDING_WAKE_KEY, false);
		return true;
	} catch { return false; }
}

const ago = (ms: number): string => {
	const mins = Math.max(0, Math.round(ms / 60000));
	return mins < 1 ? 'just now' : mins < 60 ? `${mins} min ago` : mins < 1440 ? `${Math.round(mins / 60)} h ago` : `${Math.round(mins / 1440)} d ago`;
};

/**
 * Pure: the run that set this flag is still going. A background that was stopped leaves its
 * flag behind, so the flag counts only while a run gives signs of life, and only when that
 * run is the one that set it.
 */
export const isRunning = (s: Pick<ScheduleState, 'running' | 'lastAttemptAt'>, beat: Beat | null, now: number): boolean =>
	s.running && s.lastAttemptAt !== null && beat !== null && now - beat.at < BEAT_STALE_MS && s.lastAttemptAt >= beat.since;

/** What Settings says about a run that did not get to its end. */
export const CUT_OFF = 'Stopped before it finished. The next sync goes on from there.';

/**
 * Pure: a message came from one of the clipper's own pages (settings, side
 * panel). Those pages run in a tab (options open_in_tab), so sender.tab is set
 * for them too; the page URL is what tells them apart from content scripts.
 */
export function isOwnPageSender(sender: any, runtimeId: string, extensionBaseUrl: string): boolean {
	if (!sender || sender.id !== runtimeId) return false;
	const url = typeof sender.url === 'string' ? sender.url : '';
	return extensionBaseUrl !== '' && url.startsWith(extensionBaseUrl);
}

/** Pure: the one status line for the schedule. */
export function describeScheduleStatus(s: ScheduleState, beat: Beat | null, now: number): string {
	if (isRunning(s, beat, now) && s.step) {
		return `${s.step.index} of ${s.step.total}: ${s.step.name}`;
	}
	if (s.running) return CUT_OFF;
	if (s.lastFinishedAt === null) return 'No sync yet.';
	return `Last sync ${ago(now - s.lastFinishedAt)}${s.lastSummary ? `. ${s.lastSummary}` : ''}`;
}
