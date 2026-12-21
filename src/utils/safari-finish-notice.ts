// The one-time notice in the popup, in Safari on the Mac: from now on a waiting save is read in a
// tab that opens behind the open one. No tab opens before it has been read, because access to
// every website can be given in Safari's settings without ever seeing the popup. The time it was
// read also starts the minutes before the first check, which leave time to turn it off.
import browser from './browser-polyfill';

// The name stays as first shipped: a copy that already wrote it keeps its answer.
const KEY = 'finish:toldAt';

/** When the notice was read, or null while it has not been. */
export async function noticeReadAt(): Promise<number | null> {
	const at = (await browser.storage.local.get(KEY))[KEY];
	return typeof at === 'number' ? at : null;
}

/** Notes that the notice was read. Only the first time counts: a later call changes nothing. */
export async function markNoticeRead(): Promise<void> {
	if ((await noticeReadAt()) === null) await browser.storage.local.set({ [KEY]: Date.now() });
}
