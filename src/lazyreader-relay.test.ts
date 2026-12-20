// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://lazyreader.app/waiting" }
import { afterEach, describe, expect, it, vi } from 'vitest';

const FINISH = 'data-lazyreader-clipper-finish';
const CLIPPER = 'data-lazyreader-clipper';

/** The marks on the page and the messages the background got, after the site sent both of its own. */
async function onTheSite(safari: boolean, permissions: string[], ready: boolean | 'late' = true) {
	const asked: string[] = [];
	vi.resetModules();
	vi.stubGlobal('SAFARI_APP', safari);
	vi.stubGlobal('chrome', { runtime: {
		getManifest: () => ({ permissions, background: { service_worker: 'background.js' } }),
		sendMessage: (message: { action: string }, reply?: (r: object) => void) => { asked.push(message.action); if (message.action === 'finishReady') { if (ready === 'late' && !asked.includes('late')) { asked.push('late'); return reply?.(undefined as any); } reply?.({ ready: !!ready }); } },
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
		expect(await onTheSite(true, ['alarms'])).toEqual({ asked: ['finishReady', 'finishNow'], finish: true, connect: false });
	});
	it('in Safari, when the background answers late: asked again, and the page is told', async () => {
		vi.useFakeTimers();
		const told: unknown[] = [];
		const post = vi.spyOn(window, 'postMessage').mockImplementation((m: unknown) => { told.push(m); });
		const seen = await onTheSite(true, ['alarms'], 'late');
		expect(seen.finish).toBe(false);
		await vi.advanceTimersByTimeAsync(1000);
		expect([document.documentElement.hasAttribute(FINISH), told]).toEqual([true, [{ type: 'lazyreader:clipper-finish-ready' }]]);
		post.mockRestore();
		vi.useRealTimers();
	});
	it('in Safari nothing, when a press on "Finish now" would do nothing', async () => {
		expect((await onTheSite(true, ['alarms'], false)).finish).toBe(false);
	});
	it('elsewhere that it can be connected too', async () => {
		expect(await onTheSite(false, ['offscreen'])).toEqual({ asked: ['connectClipper', 'finishNow'], finish: true, connect: true });
	});
});
