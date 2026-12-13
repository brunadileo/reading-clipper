// @vitest-environment jsdom
// Firefox for Android has no commands and no contextMenus API. The background script must still start.
import { describe, it, expect, vi } from 'vitest';

const h = vi.hoisted(() => {
	// Every other part of the browser API: any path exists, can be called and answers with nothing.
	const calls: string[] = [];
	const missing = ['commands', 'contextMenus'];
	const api = (path: string): any => new Proxy(function () {}, {
		get: (_t, key) => {
			if (typeof key !== 'string' || key === 'then') return undefined;
			if (!path && missing.includes(key)) return undefined;
			return api(path ? `${path}.${key}` : key);
		},
		apply: () => {
			calls.push(path);
			const answer = path.endsWith('.getURL') ? 'moz-extension://id/' : path.endsWith('.getMessage') ? '' : undefined;
			if (answer !== undefined) return answer;
			return Promise.resolve(path.endsWith('.query') ? [] : {});
		},
	});
	return { calls, browser: api('') };
});

vi.mock('webextension-polyfill', () => ({ default: h.browser }));
vi.mock('./browser-polyfill', () => ({ default: h.browser }));

describe('background without commands and contextMenus', () => {
	it('starts, and gets to the last step of its setup', async () => {
		vi.stubGlobal('chrome', h.browser);
		vi.stubGlobal('browser', h.browser);
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		await import('../background');
		await vi.waitFor(() => expect(h.calls).toContain('action.setPopup'));
		// The menu rebuild is debounced by 100ms.
		await new Promise((r) => setTimeout(r, 200));
		expect(errors).not.toHaveBeenCalled();
	});
});
