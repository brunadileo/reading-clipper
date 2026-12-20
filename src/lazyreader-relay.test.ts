// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://lazyreader.app/waiting" }
import { afterEach, describe, expect, it, vi } from 'vitest';

const FINISH = 'data-lazyreader-clipper-finish';
const CLIPPER = 'data-lazyreader-clipper';

/** The marks on the page and the messages the background got, after the site sent both of its own. */
async function onTheSite(safari: boolean, permissions: string[]) {
	const asked: string[] = [];
	vi.resetModules();
	vi.stubGlobal('SAFARI_APP', safari);
	vi.stubGlobal('chrome', { runtime: {
		getManifest: () => ({ permissions, background: { service_worker: 'background.js' } }),
		sendMessage: (message: { action: string }) => { asked.push(message.action); },
	} });
	for (const name of [FINISH, CLIPPER]) document.documentElement.removeAttribute(name);
	const added: any[] = [];
	const add = vi.spyOn(window, 'addEventListener').mockImplementation((_type: string, fn: any) => { added.push(fn); });
	await import('./lazyreader-relay');
	add.mockRestore();
	for (const data of [{ type: 'lazyreader:connect-clipper', token: 'a'.repeat(64) }, { type: 'lazyreader:finish-now' }]) {
		for (const fn of added) fn({ origin: 'https://lazyreader.app', source: window, data });
	}
	return { asked, finish: document.documentElement.hasAttribute(FINISH), connect: document.documentElement.hasAttribute(CLIPPER) };
}

describe('what lazyreader.app learns from the clipper', () => {
	afterEach(() => vi.unstubAllGlobals());
	it('in Safari only that it can finish saves: the app holds the sign-in, so no token is taken', async () => {
		expect(await onTheSite(true, ['alarms'])).toEqual({ asked: ['finishNow'], finish: true, connect: false });
	});
	it('elsewhere that it can be connected too', async () => {
		expect(await onTheSite(false, ['offscreen'])).toEqual({ asked: ['connectClipper', 'finishNow'], finish: true, connect: true });
	});
});
