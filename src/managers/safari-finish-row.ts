// The row in the popup that turns "finish waiting articles" on and off in Safari on the
// Mac, where the clipper has no settings page. Hidden everywhere else.
import browser from '../utils/browser-polyfill';
import { finishSupported } from '../utils/finish-support';
import { getMessage } from '../utils/i18n';
import { SAFARI_STARTS_ON, TOLD_KEY } from '../utils/safari-finish-options';
import { FINISH_ORIGINS, isEnabled, loadFinishState } from '../utils/waiting-finisher';

const store = {
	get: async (key: string) => (await browser.storage.local.get(key))[key],
	set: (key: string, value: unknown) => browser.storage.local.set({ [key]: value }),
};

export async function showSafariFinishRow(): Promise<void> {
	const row = document.getElementById('finish-row');
	const toggle = document.getElementById('finish-row-switch') as HTMLInputElement | null;
	const line = document.getElementById('finish-row-line');
	if (!row || !toggle || !line || !finishSupported()) return;

	const draw = async () => {
		const state = await loadFinishState(store);
		const allowed = await browser.permissions.contains({ origins: FINISH_ORIGINS }).catch(() => false);
		const told = typeof (await store.get(TOLD_KEY)) === 'number';
		// Without access it does nothing, so it shows off, and the press that turns it on asks for access.
		toggle.checked = allowed && isEnabled(state, true, SAFARI_STARTS_ON);
		line.textContent = getMessage(state.enabled && !allowed ? 'finishRowNeedsAccess' : toggle.checked && !told ? 'finishRowNotice' : 'finishRowHow');
		if (allowed && !told) await store.set(TOLD_KEY, Date.now());
	};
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
