// The row in the popup that turns "finish waiting articles" on and off in Safari on the
// Mac, where the clipper has no settings page. Hidden everywhere else.
import browser from '../utils/browser-polyfill';
import { finishSupported } from '../utils/finish-support';
import { getMessage } from '../utils/i18n';
import { SAFARI_STARTS_ON } from '../utils/safari-finish-options';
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

	const mayReadAll = () => browser.permissions.contains({ origins: FINISH_ORIGINS }).catch(() => false);
	const describe = async () => {
		line.textContent = getMessage(toggle.checked && !(await mayReadAll()) ? 'finishRowNeedsAccess' : 'finishRowHow');
	};
	// Untouched and without access it shows off, so that the press that turns it on asks for access.
	toggle.checked = isEnabled(await loadFinishState(store), await mayReadAll(), SAFARI_STARTS_ON);
	await describe();
	row.hidden = false;

	toggle.addEventListener('change', () => {
		const enabled = toggle.checked;
		// Asked inside the click, before anything is awaited. The switch does not wait for the
		// answer: Safari may close the popup when it asks, and access can be given later too.
		const asked = enabled ? browser.permissions.request({ origins: FINISH_ORIGINS }).catch(() => false) : Promise.resolve();
		void (async () => {
			const reply = await browser.runtime.sendMessage({ action: 'finishSetEnabled', enabled }).catch(() => null) as { ok?: boolean } | null;
			if (!reply?.ok) toggle.checked = !enabled;
			await asked;
			await describe();
		})();
	});
}
