// The row in the popup that turns "finish waiting articles" on and off in Safari on the
// Mac, where the clipper has no settings page. Hidden everywhere else.
import browser from '../utils/browser-polyfill';
import { finishSupported } from '../utils/finish-support';
import { getMessage } from '../utils/i18n';
import { markNoticeRead, noticeReadAt } from '../utils/safari-finish-notice';
import { SAFARI_STARTS_ON } from '../utils/safari-finish-options';
import { FINISH_ORIGINS, isEnabled, loadFinishState } from '../utils/waiting-finisher';

const store = {
	get: async (key: string) => (await browser.storage.local.get(key))[key],
	set: (key: string, value: unknown) => browser.storage.local.set({ [key]: value }),
};

const allSitesAllowed = () => browser.permissions.contains({ origins: FINISH_ORIGINS }).catch(() => false);

// About as long as it takes to read the notice.
const READ_MS = 5000;

let quickClip = false;
/** The popup was opened by the shortcut that saves without a look at the form: what it shows was not read. */
export function popupForQuickClip(): void {
	quickClip = true;
}

export async function showSafariFinishRow(): Promise<void> {
	const row = document.getElementById('finish-row');
	const toggle = document.getElementById('finish-row-switch') as HTMLInputElement | null;
	const line = document.getElementById('finish-row-line');
	if (!row || !toggle || !line || !finishSupported()) return;

	const draw = async () => {
		const state = await loadFinishState(store);
		const allowed = await allSitesAllowed();
		// Without access it does nothing, so it shows off, and the press that turns it on asks for access.
		toggle.checked = allowed && isEnabled(state, true, SAFARI_STARTS_ON);
		const notice = toggle.checked && (await noticeReadAt()) === null;
		line.textContent = getMessage(state.enabled && !allowed ? 'finishRowNeedsAccess' : notice ? 'finishRowNotice' : 'finishRowHow');
		if (notice && !readTimer) readTimer = setTimeout(() => void noticeMayBeRead(), READ_MS);
	};
	let readTimer: ReturnType<typeof setTimeout> | undefined;
	// The notice counts as read once someone points at the row or stays long enough to read it.
	// A popup that closes itself after a save is gone before then. Without access the line
	// shows something else, so nothing was read.
	const noticeMayBeRead = async () => {
		if (!quickClip && (await allSitesAllowed())) await markNoticeRead();
	};
	row.addEventListener('pointerenter', () => void noticeMayBeRead());
	row.addEventListener('focusin', () => void noticeMayBeRead());
	await draw();
	row.hidden = false;
	// The mark that asked for a look at this row (safari-finisher.ts).
	void browser.action.setBadgeText({ text: '' }).catch(() => {});

	toggle.addEventListener('change', () => {
		const enabled = toggle.checked;
		// Asked inside the click, before anything is awaited. The choice is kept without waiting for
		// the answer: Safari may close the popup when it asks, and access can be given later too.
		const asked = enabled ? browser.permissions.request({ origins: FINISH_ORIGINS }).catch(() => false) : Promise.resolve();
		void (async () => {
			await browser.runtime.sendMessage({ action: 'finishSetEnabled', enabled }).catch(() => null);
			await asked;
			await draw();
		})();
	});
}
