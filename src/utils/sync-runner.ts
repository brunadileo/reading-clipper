// Browser wiring for the one clipper sync schedule (READ-181 choice 26, over
// READ-37 Substack, READ-39 Instagram and the waiting-article finisher).
// Runs in the background worker only. The rules live in sync-schedule.ts,
// substack-sync.ts, instagram-sync.ts and waiting-finisher.ts; this file
// connects them to chrome.storage.local, the alarms and the idle event.
import browser from './browser-polyfill';
import { buildReadingCaptureBody, postCapture } from './reading-sender';
import { loadReadingSettings } from './storage-utils';
import { loadState, saveState, type SyncDeps, type SyncService } from './sync-core';
import { fetchIsAdmin } from './admin-role';
import { runSubstackSync } from './substack-sync';
import { runInstagramSync } from './instagram-sync';
import { applyYoutubeConfig, checkPlaylist, extractPlaylistId, hasSource, runYoutubeSync, type YoutubeConfigChange, type YoutubeDeps } from './youtube-sync';
import { readYouTubeTranscript } from './youtube-transcript';
import { buildAuthorization } from './sapisid-hash';
import { runMediumSync, type MediumRunResult } from './medium-sync';
import { closeLeftoverMediumWindow, makeMediumDeps, releaseMediumOffscreen } from './medium-runner';
import { closeInPageTab, cookiesApi, inPageDeps } from './in-page-deps';
import { runRedditSync } from './reddit-sync';
import { runXSync } from './x-sync';
import { runThreadsSync } from './threads-sync';
import { runLinkedinSync } from './linkedin-sync';
import { runTiktokSync } from './tiktok-sync';
import type { ListRunKind, ListRunResult } from './sync-list';
import { finishSupported } from './finish-support';
import { ownPageSender, runFinish, trustedSender } from './waiting-runner';
import { IS_STORE_BUILD } from './store-build';
import { isEnabled, loadFinishState } from './waiting-finisher';
import {
	JOB_ORDER, intervalMinutes, isFrequency, loadSchedule, manualOnly, nextDueAt, runSequence, saveSchedule,
	type SequenceTrigger, type SyncJob,
} from './sync-schedule';

export const SYNC_ALARM = 'clipper-sync';
// Alarms from before choice 26, cleared on start so nothing runs on its own.
const OLD_ALARMS = ['substack-sync', 'finish-waiting'];
export const IDLE_INTERVAL_SECONDS = 15 * 60;
// The check for waiting saves has its own alarm, so a save does not wait for the
// next sync, and it keeps running under "Only when I press Sync now".
export const POLL_ALARM = 'waiting-saves-check';
export const POLL_MINUTES = 5;
// A sync that came due while another run held the lock tries again this much later.
const BUSY_RETRY_MINUTES = 1;

const store = {
	async get(key: string) {
		const r = await browser.storage.local.get(key);
		return r[key];
	},
	async set(key: string, value: any) {
		await browser.storage.local.set({ [key]: value });
	},
};

function makeDeps(service: SyncService): SyncDeps {
	return {
		store,
		fetchFn: (input, init) => fetch(input, init),
		sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
		now: () => Date.now(),
		send: async (post, text, html) => {
			const settings = await loadReadingSettings();
			const body = buildReadingCaptureBody({
				url: post.url,
				title: post.title,
				siteName: post.siteName,
				text: text ?? '',
				html,
				// source stays for a server that predates `via`. YouTube has no `via`
				// value yet: the server shows it as a token save (plan choice 5).
				source: service,
				via: service === 'youtube' ? undefined : `${service}-saved`,
				tags: post.tags,
				images: post.images,
				resend: post.resend,
			});
			return postCapture(body, settings.captureUrl, settings.token);
		},
		// The cookie reader and the in-page fetch (the store build has neither: in-page-deps.ts is swapped for a stub).
		...inPageDeps(),
	};
}

// READ-581: the networks run by sync-list.ts. LinkedIn is strict about automated
// reading, so it runs only from a button, like Medium.
type ListService = 'reddit' | 'x' | 'threads' | 'linkedin' | 'tiktok';
type ListServiceDef = { name: string; buttonOnly?: boolean; run: (deps: SyncDeps, kind: ListRunKind) => Promise<ListRunResult & { threadsMissed?: number }> };
const ALL_LIST_SERVICES: Record<ListService, ListServiceDef> = {
	reddit: { name: 'Reddit', run: runRedditSync },
	x: { name: 'X', run: runXSync },
	threads: { name: 'Threads', run: runThreadsSync },
	linkedin: { name: 'LinkedIn', buttonOnly: true, run: runLinkedinSync },
	tiktok: { name: 'TikTok', run: runTiktokSync },
};
// READ-385: the store build has none of these networks (the webpack build also swaps their modules out).
const LIST_SERVICES: Record<ListService, ListServiceDef> = IS_STORE_BUILD ? ({} as Record<ListService, ListServiceDef>) : ALL_LIST_SERVICES;
const isListService = (id: string): id is ListService => Object.prototype.hasOwnProperty.call(LIST_SERVICES, id);

/** Pure: the result line of a list sync. A stop keeps what was saved before it. */
export function listLine(name: string, r: ListRunResult & { threadsMissed?: number }): string {
	if (r.stopped === 'signed-out') return `sign in to ${name} in this browser`;
	const saved = `${r.sent} saved`;
	if (r.stopped) return `${r.message ?? `stopped (${r.stopped})`}${r.sent ? ` (${saved})` : ''}`;
	return r.threadsMissed ? `${saved}, ${r.threadsMissed} without the rest of the thread` : saved;
}

async function runList(service: ListService, kind: ListRunKind): Promise<string> {
	const def = LIST_SERVICES[service];
	try {
		return listLine(def.name, await def.run(makeDeps(service), kind));
	} finally {
		// A background tab opened for a request sent from the site's own page (Threads).
		await closeInPageTab().catch(() => {});
	}
}

/**
 * YouTube also reads transcripts in the browser (credentials omit) and, for the
 * paging call only, builds the SAPISIDHASH header from the SAPISID cookie. The
 * cookie is read here, in the worker, and only the header leaves it, only to
 * youtube.com. Without the optional `cookies` permission chrome.cookies is
 * absent and the paging call goes without the header.
 */
function makeYoutubeDeps(): YoutubeDeps {
	const base = makeDeps('youtube');
	return {
		...base,
		readTranscript: (videoId) => readYouTubeTranscript(base.fetchFn, videoId),
		authHeader: () => buildAuthorization(cookiesApi(), Date.now()),
	};
}

// READ-385: the store build runs Substack and the finisher only.
const SYNC_SERVICES: SyncService[] = IS_STORE_BUILD ? ['substack'] : ['substack', 'instagram', 'youtube', 'medium', 'reddit', 'x', 'threads', 'linkedin', 'tiktok'];

const alarms = () => (typeof chrome !== 'undefined' ? (chrome as any).alarms : undefined);

const sequenceDeps = {
	store,
	now: () => Date.now(),
	sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
};

const isOn = async (service: SyncService) => (await loadState(store, service)).enabled;

const finishLine = (r: Awaited<ReturnType<typeof runFinish>>) =>
	r.skipped
		? `skipped (${r.skipped})`
		: `${r.finished} finished, ${r.membersOnly} members only, ${r.unreadable} could not be opened${r.transcriptsBlocked ? ', YouTube slowed transcripts down' : ''}${r.stopped ? `, stopped (${r.stopped})` : ''}`;

async function runMedium(kind: 'manual' | 'older'): Promise<MediumRunResult> {
	try {
		return await runMediumSync(makeMediumDeps(makeDeps('medium')), kind);
	} finally {
		await releaseMediumOffscreen();
	}
}

/** READ-345: deps whose isAdmin asks the server who the stored token belongs to. */
function makeAdminDeps(service: SyncService): SyncDeps {
	return {
		...makeDeps(service),
		isAdmin: async () => {
			const { token, captureUrl } = await loadReadingSettings();
			return fetchIsAdmin(captureUrl, token);
		},
	};
}

const mediumLine = (r: MediumRunResult) =>
	r.stopped
		? (r.message ?? `stopped (${r.stopped})`)
		: `${r.sent} saved${r.linkOnly ? `, ${r.linkOnly} as links to finish` : ''}${r.message ? `. ${r.message}` : ''}`;

/**
 * The jobs in their fixed order (JOB_ORDER): Substack, Instagram, medium, finish
 * waiting, then YouTube (READ-38 choice 4). Medium (READ-36) runs only from a
 * button, never from the alarm, idle or startup. New jobs go after the existing ones. Finish stays ahead of YouTube, so a video the server parked as
 * "Waiting for transcript" is filled on the next run.
 */
function buildJobs(manual: boolean): SyncJob[] {
	const jobs: SyncJob[] = [
		{
			id: 'substack',
			name: 'Substack',
			enabled: () => isOn('substack'),
			run: async () => {
				const r = await runSubstackSync(makeDeps('substack'), manual ? 'manual' : 'alarm');
				const st = await loadState(store, 'substack');
				if (st.signedOut) return 'sign in to Substack in this browser';
				if (r.stopped) return st.lastError ?? `stopped (${r.stopped})`;
				return `${r.sent} saved, ${r.failed} could not be read`;
			},
		},
		{
			id: 'instagram',
			name: 'Instagram',
			enabled: () => isOn('instagram'),
			run: async () => {
				// Scheduled runs lean on the shared one-hour floor when the previous
				// Instagram attempt was scheduled too (see instagram-sync.ts).
				const r = await runInstagramSync(makeAdminDeps('instagram'), manual ? 'sync' : 'scheduled');
				if (r.stopped) return r.message ?? `stopped (${r.stopped})`;
				return `${r.sent} saved`;
			},
		},
		{
			id: 'medium',
			name: 'Medium',
			// Button-only (READ-36 choice 4): Sync now and the row's own Sync, never the timer.
			enabled: manualOnly(manual, () => isOn('medium')),
			run: async () => mediumLine(await runMedium('manual')),
		},
		{
			id: 'finish',
			name: 'Finish waiting articles',
			enabled: async () => finishSupported() && !!(await loadReadingSettings()).token && isEnabled(await loadFinishState(store), true),
			run: async () => finishLine(await runFinish(manual ? 'now' : 'alarm')),
		},
		{
			id: 'youtube',
			name: 'YouTube',
			enabled: () => isOn('youtube'),
			run: async () => {
				const r = await runYoutubeSync(makeYoutubeDeps(), manual ? 'manual' : 'alarm');
				const st = await loadState(store, 'youtube');
				if (r.stopped === 'no-source') return 'choose Watch later or a playlist in Settings';
				if (st.signedOut) return 'sign in to YouTube in this browser';
				if (r.stopped) return st.lastError ?? `stopped (${r.stopped})`;
				return st.lastResult ?? `${r.sent} saved`;
			},
		},
		...(Object.keys(LIST_SERVICES) as ListService[]).map((id): SyncJob => ({
			id,
			name: LIST_SERVICES[id].name,
			enabled: LIST_SERVICES[id].buttonOnly ? manualOnly(manual, () => isOn(id)) : () => isOn(id),
			run: () => runList(id, 'sync'),
		})),
	];
	if (IS_STORE_BUILD) return jobs.filter((j) => j.id === 'substack' || j.id === 'finish');
	return jobs.sort((a, b) => JOB_ORDER.indexOf(a.id as (typeof JOB_ORDER)[number]) - JOB_ORDER.indexOf(b.id as (typeof JOB_ORDER)[number]));
}

/** The finish job alone, rerun once at the end of a sequence a push wake found busy. */
function wakeJob(): SyncJob {
	return {
		id: 'finish',
		name: 'Finish waiting articles',
		enabled: async () => true,
		run: async () => finishLine(await runFinish('wake-rerun')),
	};
}

/**
 * One alarm, set to the next due time. Manual frequency means no alarm at all.
 * fullInterval pushes it a whole interval out (used when nothing was switched
 * on, so an overdue clock does not re-fire the alarm every 30 seconds).
 */
export async function scheduleAlarm(force: boolean, fullInterval = false): Promise<void> {
	const api = alarms();
	if (!api) return;
	if (!force && (await api.get(SYNC_ALARM))) return;
	await api.clear(SYNC_ALARM);
	const state = await loadSchedule(store);
	const now = Date.now();
	let due = nextDueAt(state.frequency, state.lastRunAt, now);
	if (due === null) return;
	if (fullInterval) due = Math.max(due, now + (intervalMinutes(state.frequency) ?? 0) * 60_000);
	api.create(SYNC_ALARM, { when: Math.max(due, now + 1000) });
}

/** The whole sequence (scheduled, catch-up or Sync now), then the next alarm. */
export async function runAll(trigger: SequenceTrigger) {
	const result = await runSequence(buildJobs(trigger === 'now'), sequenceDeps, trigger, { wakeJob: wakeJob() });
	if (result.skipped !== 'busy') await scheduleAlarm(true, result.skipped === 'nothing-to-run');
	// The alarm fires once and is used up now. Without a new one, a sync that came due during another run is lost.
	else if (trigger === 'alarm') alarms()?.create(SYNC_ALARM, { delayInMinutes: BUSY_RETRY_MINUTES });
	return result;
}

/** Creates the check's alarm when it is missing. Making it again on every start would restart its 5 minutes each time. */
async function ensurePollAlarm(): Promise<void> {
	const api = alarms();
	if (!api || !finishSupported() || (await api.get(POLL_ALARM))) return;
	api.create(POLL_ALARM, { periodInMinutes: POLL_MINUTES });
}

/**
 * The 5 minute check: finish waiting saves, under the same lock as every sync. It
 * always asks, also when nothing waited last time: the answer is the only way to
 * learn that something does. The finisher's own switch turns it off.
 */
export function runPoll() {
	const job = buildJobs(false).find((j) => j.id === 'finish')!;
	job.run = async () => finishLine(await runFinish('poll'));
	return runSequence([job], sequenceDeps, 'poll', { recordRun: false, quiet: true, wakeJob: wakeJob() });
}

/** Pure: the syncRun message the row Sync buttons send. All four services are accepted. */
export function isRowSyncRequest(req: { action?: string; service?: unknown; kind?: unknown }): boolean {
	return req.action === 'syncRun' && req.kind === 'now' && SYNC_SERVICES.includes(req.service as SyncService);
}

/** Load older (one service) or the web's Finish now (the finish job only), under the same lock. */
export function runOne(id: 'finish' | SyncService, trigger: 'older' | 'finish-now' | 'finish-push' | 'now') {
	if (trigger === 'now' && id !== 'finish') {
		// A service row's own Sync (READ-250): that service as a manual run, then finish, one locked sequence that leaves the schedule clock alone.
		const manualJobs = buildJobs(true);
		const job = manualJobs.find((j) => j.id === id)!;
		job.enabled = () => isOn(id);
		const finish = manualJobs.find((j) => j.id === 'finish')!;
		return runSequence([job, finish], sequenceDeps, trigger, { recordRun: false, wakeJob: wakeJob() });
	}
	const job = buildJobs(false).find((j) => j.id === id)!;
	if (trigger === 'finish-now') {
		// Works even with the finisher's own switch off, as Finish now always did.
		job.enabled = async () => finishSupported();
		job.run = async () => finishLine(await runFinish('now'));
	} else if (trigger === 'finish-push') {
		// A wake from the server: finish only, no gap; keeps the finisher's switch.
		job.run = async () => finishLine(await runFinish('push'));
	} else if (id === 'substack') {
		job.run = async () => {
			const r = await runSubstackSync(makeDeps('substack'), 'older');
			return `${r.sent} saved, ${r.failed} could not be read${r.stopped ? `, stopped (${r.stopped})` : ''}`;
		};
	} else if (id === 'medium') {
		// Load older: Medium, then finish in the same locked sequence, so the links just
		// sent without text are filled right away.
		job.enabled = () => isOn('medium');
		job.run = async () => mediumLine(await runMedium('older'));
		const finish = buildJobs(true).find((j) => j.id === 'finish')!;
		return runSequence([job, finish], sequenceDeps, trigger, { recordRun: false, wakeJob: wakeJob() });
	} else if (id === 'instagram') {
		job.run = async () => {
			const r = await runInstagramSync(makeAdminDeps('instagram'), 'older');
			return r.stopped ? (r.message ?? `stopped (${r.stopped})`) : `${r.sent} saved${r.message ? `. ${r.message}` : ''}`;
		};
	} else if (isListService(id)) {
		// Load older is a press, so the button-only rule does not apply.
		job.enabled = () => isOn(id);
		job.run = () => runList(id, 'older');
	} else if (id === 'youtube') {
		job.run = async () => {
			const r = await runYoutubeSync(makeYoutubeDeps(), 'older');
			const st = await loadState(store, 'youtube');
			if (r.stopped === 'signed-out') return 'sign in to YouTube in this browser';
			if (r.stopped) return st.lastError ?? `stopped (${r.stopped})`;
			return st.lastResult ?? `${r.sent} saved`;
		};
	}
	return runSequence([job], sequenceDeps, trigger, { recordRun: false, wakeJob: wakeJob() });
}

export function initSyncRunner(): void {
	const api = alarms();
	for (const name of OLD_ALARMS) void api?.clear(name);
	void closeLeftoverMediumWindow();
	void scheduleAlarm(false);
	void ensurePollAlarm();
	// Every listener below gives its promise back to the browser: Firefox keeps the background
	// page until it settles, where it could otherwise stop it mid-run. Chrome ignores it.
	api?.onAlarm.addListener((alarm: { name: string }) => {
		if (alarm.name === SYNC_ALARM) return runAll('alarm');
		if (alarm.name === POLL_ALARM) return runPoll();
		return undefined;
	});
	// Catch-up: Chrome was closed when a run came due. runSequence ignores the
	// trigger unless a full interval has passed since the last run started.
	const idle = typeof chrome !== 'undefined' ? (chrome as any).idle : undefined;
	idle?.setDetectionInterval?.(IDLE_INTERVAL_SECONDS);
	idle?.onStateChanged?.addListener((state: string) => (state === 'active' ? runAll('idle') : undefined));
	browser.runtime.onStartup?.addListener(() => scheduleAlarm(false).then(() => runAll('startup')) as Promise<any>);
	browser.runtime.onInstalled.addListener(() => {
		// force: loadSchedule may just have moved Twice a day to Every hour (READ-247), so the old 12 h alarm must go.
		void scheduleAlarm(true);
	});

	browser.runtime.onMessage.addListener((request: unknown, sender: unknown, sendResponse: (r?: any) => void): true | undefined => {
		const req = request as { action?: string; service?: SyncService; enabled?: boolean; kind?: string; frequency?: unknown; input?: unknown; change?: unknown };
		if (!req || typeof req !== 'object') return undefined;
		// Settings opens in a tab, so the page URL (not sender.tab) marks our own pages.
		const fromSettings = ownPageSender(sender);
		const reply = (p: Promise<unknown>) => {
			p.then((result) => sendResponse({ ok: true, result })).catch((e) => sendResponse({ ok: false, error: String(e) }));
			return true as const;
		};

		if (req.action === 'syncNow') {
			return fromSettings ? reply(runAll('now')) : undefined;
		}
		// The lazyreader.app relay is allowed here and runs the finish job only.
		if (req.action === 'finishNow') {
			return trustedSender(sender) ? reply(runOne('finish', 'finish-now')) : undefined;
		}
		if (req.action === 'syncSetFrequency') {
			if (!fromSettings || !isFrequency(req.frequency)) return undefined;
			const frequency = req.frequency;
			return reply((async () => {
				const state = await loadSchedule(store);
				state.frequency = frequency;
				await saveSchedule(store, state);
				await scheduleAlarm(true);
			})());
		}
		if (req.action === 'syncSetEnabled' && SYNC_SERVICES.includes(req.service as SyncService)) {
			if (!fromSettings) return undefined;
			const service = req.service as SyncService;
			return reply((async () => {
				const state = await loadState(store, service);
				state.enabled = !!req.enabled;
				await saveState(store, service, state);
			})());
		}
		if (req.action === 'syncRun' && req.kind === 'older' && SYNC_SERVICES.includes(req.service as SyncService)) {
			return fromSettings ? reply(runOne(req.service as SyncService, 'older')) : undefined;
		}
		// A service row's own Sync button (READ-250): that service then finish, never from the timer.
		if (req.action === 'syncRun' && isRowSyncRequest(req)) {
			return fromSettings ? reply(runOne(req.service as SyncService, 'now')) : undefined;
		}
		// READ-581: a network's own switches (X: likes, threads). Only true or false is kept.
		if (req.action === 'syncSetOption' && isListService(String(req.service)) && typeof (req as any).option === 'string') {
			if (!fromSettings) return undefined;
			const service = req.service as SyncService;
			const option = String((req as any).option).slice(0, 40);
			return reply((async () => {
				const state = await loadState(store, service);
				// A run holds its own copy of the state and saves it at the end, which would undo this.
				if (state.running && Date.now() - (state.lastAttemptAt ?? 0) < 15 * 60 * 1000) throw new Error('A sync is running. Try again when it ends.');
				state.options = { ...(state.options ?? {}), [option]: (req as any).value === true };
				await saveState(store, service, state);
			})());
		}
		// YouTube settings: check a pasted playlist (title or the reason it fails).
		if (!IS_STORE_BUILD && req.action === 'youtubeCheckPlaylist' && typeof req.input === 'string') {
			if (!fromSettings) return undefined;
			const input = req.input;
			return reply(checkPlaylist(makeDeps('youtube'), input));
		}
		// YouTube settings: Watch later, the checked playlist, Include Shorts. Not while a run holds the state.
		if (!IS_STORE_BUILD && req.action === 'youtubeSetConfig' && req.change && typeof req.change === 'object') {
			if (!fromSettings) return undefined;
			const change = req.change as YoutubeConfigChange & { playlistInput?: string };
			return reply((async () => {
				const state = await loadState(store, 'youtube');
				if (state.running && Date.now() - (state.lastAttemptAt ?? 0) < 15 * 60 * 1000) throw new Error('A YouTube sync is running. Try again when it ends.');
				const next: YoutubeConfigChange = { watchLater: change.watchLater, includeShorts: change.includeShorts };
				// A playlist is accepted only as a checked id plus its title; clearing sends null.
				if (change.playlist === null) next.playlist = null;
				else if (change.playlist && extractPlaylistId(change.playlist.id) && typeof change.playlist.title === 'string') next.playlist = { id: change.playlist.id, title: change.playlist.title };
				applyYoutubeConfig(state, next);
				await saveState(store, 'youtube', state);
				return { hasSource: hasSource(state) };
			})());
		}
		return undefined;
	});
}
