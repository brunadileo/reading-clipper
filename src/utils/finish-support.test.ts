import { afterEach, describe, expect, it, vi } from 'vitest';
import { canFinishArticles, finishSupported } from './finish-support';

const serviceWorker = { service_worker: 'background.js' };
const page = { scripts: ['background.js'] };
const run = (manifest: unknown, api: object = {}) => {
	vi.stubGlobal('chrome', { runtime: { getManifest: () => manifest }, ...api });
	return finishSupported();
};

afterEach(() => vi.unstubAllGlobals());

describe('can this build finish waiting saves', () => {
	it('yes with an offscreen document or a background page, no with neither', () => {
		expect(canFinishArticles({ permissions: ['offscreen'], background: serviceWorker })).toBe(true);
		expect(canFinishArticles({ permissions: ['alarms'], background: page })).toBe(true);
		expect(canFinishArticles({ permissions: ['alarms'], background: serviceWorker })).toBe(false);
		expect(canFinishArticles({ background: { scripts: [] } })).toBe(false);
		expect(canFinishArticles(undefined)).toBe(false);
	});
	it('the running build gives the same answer', () => {
		expect(run({ permissions: ['offscreen'], background: serviceWorker }, { offscreen: {} })).toBe(true);
		expect(run({ permissions: [], background: page })).toBe(true);
		expect(run({ permissions: [], background: serviceWorker })).toBe(false);
	});
	it('no in a browser that took the Chrome package without having the offscreen API', () => {
		expect(run({ permissions: ['offscreen'], background: serviceWorker })).toBe(false);
	});
	it('no outside an extension', () => {
		vi.stubGlobal('chrome', undefined);
		expect(finishSupported()).toBe(false);
	});
});
