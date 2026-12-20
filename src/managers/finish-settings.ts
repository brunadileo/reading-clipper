// READ-181: "Finish waiting articles on this computer" switch in the Sync section.
// The Finish now button is gone: Sync now runs it (choice 26).
import browser from '../utils/browser-polyfill';
import { describeCheck, describeFinishStatus, FINISH_ORIGINS, finishNeedsAccess, HIDE_TABS, isEnabled, loadFinishState } from '../utils/waiting-finisher';
import { setText } from '../utils/set-text';
import { finishSupported } from '../utils/finish-support';
import { describePushStatus, loadPushState } from '../utils/clipper-push';
import { loadReadingSettings } from '../utils/storage-utils';
import { loadBeat } from '../utils/sync-schedule';

const store = {
	async get(key: string) {
		const r = await browser.storage.local.get(key);
		return r[key];
	},
	async set(key: string, value: any) {
		await browser.storage.local.set({ [key]: value });
	},
};

async function hasAccess(): Promise<boolean> {
	try { return await browser.permissions.contains({ origins: FINISH_ORIGINS }); } catch { return false; }
}

// Whether the 5 minute check runs at all, as the last refresh found it.
let checks = false;

async function refresh(): Promise<void> {
	const state = await loadFinishState(store);
	const hasToken = !!(await loadReadingSettings()).token;
	const access = await hasAccess();
	const toggle = document.getElementById('finish-toggle') as HTMLInputElement | null;
	const status = document.getElementById('finish-status');
	const allow = document.getElementById('finish-allow') as HTMLButtonElement | null;
	// Without the all-sites grant the finisher does not run, so the switch shows off.
	const on = isEnabled(state, hasToken) && access;
	checks = on;
	if (allow) allow.hidden = !finishNeedsAccess(state, hasToken, access);
	if (toggle) {
		toggle.checked = on;
		toggle.closest('.checkbox-container')?.classList.toggle('is-enabled', on);
	}
	setText(status, describeFinishStatus(state, hasToken, await loadBeat(store), Date.now(), access));
	setText(document.getElementById('finish-check'), describeCheck(state, on, Date.now()));
	setText(document.getElementById('finish-instant'), describePushStatus(await loadPushState(store), on));
	const list = document.getElementById('finish-open-list');
	if (list) list.hidden = !on;
}

/**
 * The browser's notice about hidden tabs hangs on the extensions button. Zen does not show
 * that button by default, so there the notice closes at once and comes back every time.
 */
async function showZenNote(): Promise<void> {
	const note = document.getElementById('finish-zen-note');
	// Zen calls itself Firefox there, and adds a field of its own.
	const info = await browser.runtime.getBrowserInfo?.().catch(() => null);
	if (note) note.hidden = !(info && 'zen' in info);
}

export function initializeFinishSettings(): void {
	const toggle = document.getElementById('finish-toggle') as HTMLInputElement | null;
	if (!toggle) return;
	// A build that cannot finish has no row: sync-settings.ts hides it, before it numbers them.
	if (!finishSupported()) return;
	const status = document.getElementById('finish-status');
	const allow = document.getElementById('finish-allow') as HTMLButtonElement | null;
	const manifest = browser.runtime.getManifest() as { permissions?: string[]; optional_permissions?: string[] };
	const asksToHideTabs = !!manifest.optional_permissions?.includes(HIDE_TABS);
	const note = document.getElementById('finish-hidden-tab-note');
	const hidesTabs = asksToHideTabs || !!manifest.permissions?.includes(HIDE_TABS);
	if (note) note.hidden = !hidesTabs;
	if (hidesTabs) void showZenNote();
	// One question for both: which sites, and hiding the tab a page is read in.
	const wanted = { origins: FINISH_ORIGINS, ...(asksToHideTabs ? { permissions: [HIDE_TABS] } : {}) };
	// permissions.request has to run inside the click, before any await.
	const askAccess = (): Promise<boolean> => browser.permissions.request(wanted as any).catch(() => false);
	const denied = () => { if (status) status.textContent = 'Not allowed, so this stays off. Press Allow access to try again.'; };
	toggle.addEventListener('change', () => {
		const wantOn = toggle.checked;
		const granted: Promise<boolean> = wantOn ? askAccess() : Promise.resolve(true);
		void granted.then(async (ok) => {
			if (!ok) {
				toggle.checked = false;
				await refresh();
				denied();
				return;
			}
			await browser.runtime.sendMessage({ action: 'finishSetEnabled', enabled: wantOn });
			await refresh();
		});
	});
	allow?.addEventListener('click', () => {
		void askAccess().then(async (ok) => {
			if (ok) await browser.runtime.sendMessage({ action: 'finishSetEnabled', enabled: true });
			await refresh();
			if (!ok) denied();
		});
	});
	browser.storage.onChanged.addListener((_c, area) => { if (area === 'local') void refresh(); });
	// "3 min ago" gets older by itself, and a run that dies writes nothing.
	setInterval(async () => {
		const state = await loadFinishState(store);
		if (state.running) return refresh();
		setText(document.getElementById('finish-check'), describeCheck(state, checks, Date.now()));
	}, 30_000);
	// The grant can also change from the browser's own page for extensions.
	browser.permissions.onAdded?.addListener(() => void refresh());
	browser.permissions.onRemoved?.addListener(() => void refresh());
	void refresh();
}
