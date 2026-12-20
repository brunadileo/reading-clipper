import { afterEach, describe, expect, it, vi } from 'vitest';
import browser from './browser-polyfill';
import { closePageFetchTab, pageRead } from './page-fetch';

describe('the tab a request is sent from', () => {
	const api = browser as any;
	const query = api.tabs.query;
	afterEach(async () => {
		await closePageFetchTab();
		api.tabs.query = query;
		for (const name of ['create', 'get', 'remove']) delete api.tabs[name];
		delete api.windows;
		vi.unstubAllGlobals();
	});
	function open(windows: object[], tabs: object[] = []) {
		const created: any[] = [];
		api.windows = { getAll: async () => windows };
		Object.assign(api.tabs, {
			query: async () => tabs,
			create: async (props: object) => { created.push(props); return { id: 5 }; },
			get: async () => ({ status: 'complete', url: 'https://site.example.com/me' }),
			remove: async () => {},
		});
		const used: number[] = [];
		vi.stubGlobal('chrome', { scripting: { executeScript: async (call: any) => { used.push(call.target.tabId); return [{ result: { text: 'me' } }]; } } });
		return { created, used };
	}
	const PAGE = 'https://site.example.com/me';

	it('opens in a window it names, since the browser may have none in front', async () => {
		const t = open([{ id: 1, incognito: true, focused: true }, { id: 2, incognito: false }]);
		expect(await pageRead(PAGE, 'x')).toBe('me');
		expect(t.created).toEqual([{ url: PAGE, active: false, windowId: 2 }]);
	});
	it('says so when no window is open', async () => {
		open([]);
		await expect(pageRead(PAGE, 'x')).rejects.toThrow('No browser window is open');
	});
	it('uses a tab that is open already, but not one of a private window', async () => {
		const t = open([{ id: 2, incognito: false }], [{ id: 8, status: 'complete', incognito: true }, { id: 9, status: 'complete', incognito: false }]);
		await pageRead(PAGE, 'x');
		expect(t.used).toEqual([9]);
		expect(t.created).toEqual([]);
	});
	it('leaves the window alone in which a waiting save is being read', async () => {
		const t = open([{ id: 2, incognito: false }], [{ id: 8, windowId: 70, status: 'complete' }, { id: 9, windowId: 2, status: 'complete' }]);
		(globalThis as any).chrome.storage = { session: { get: async () => ({ 'finish:openWindowId': 70 }) } };
		await pageRead(PAGE, 'x');
		expect(t.used).toEqual([9]);
	});
});
