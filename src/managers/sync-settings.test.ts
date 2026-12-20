// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ order: [] as string[], grant: true, lastRequest: undefined as any }));
vi.mock('../utils/browser-polyfill', () => ({
	default: {
		permissions: { request: vi.fn((arg: unknown) => { h.order.push('request'); h.lastRequest = arg; return Promise.resolve(h.grant); }) },
		runtime: { sendMessage: vi.fn(async (m: any) => { h.order.push(`send:${m.action}`); return { ok: true }; }) },
		storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) }, onChanged: { addListener: vi.fn() } },
	},
}));

vi.mock('../utils/offscreen-doc', () => ({ offscreenSupported: () => true }));

import browser from '../utils/browser-polyfill';
import { emptyState } from '../utils/sync-core';
import { CUT_OFF } from '../utils/sync-schedule';
import { describeSyncStatus, initializeSyncSettings, switchOnQuestion } from './sync-settings';

describe('switch-on cost question', () => {
	it('is asked for Medium, Instagram and a never-run YouTube, not for Substack', () => {
		expect(switchOnQuestion('medium', false)).toContain('Turn Medium on?');
		expect(switchOnQuestion('instagram', false)).toContain('Turn Instagram on?');
		expect(switchOnQuestion('youtube', true)).toContain('Turn YouTube on?');
		expect(switchOnQuestion('youtube', false)).toBeNull();
		expect(switchOnQuestion('substack', true)).toBeNull();
	});
	it('READ-581: is asked for each of the five social networks', () => {
		for (const [service, name] of [['reddit', 'Reddit'], ['x', 'X'], ['threads', 'Threads'], ['linkedin', 'LinkedIn'], ['tiktok', 'TikTok']] as const) {
			expect(switchOnQuestion(service, false)).toContain(`Turn ${name} on?`);
		}
	});
});

describe('switch-on order (READ-250 choice 3)', () => {
	let confirm: ReturnType<typeof vi.fn>;
	beforeEach(() => {
		h.order.length = 0;
		h.grant = true;
		confirm = vi.fn(() => { h.order.push('confirm'); return true; });
		vi.stubGlobal('confirm', confirm);
		(window as any).confirm = confirm;
		document.body.innerHTML = ['sync-frequency', 'sync-all-now'].map((id) => `<div id="${id}"></div>`).join('')
			+ ['substack', 'instagram', 'medium', 'youtube'].map((s) => `<div class="checkbox-container"><input type="checkbox" id="sync-${s}-toggle"/></div><button id="sync-${s}-older"></button><button id="sync-${s}-run" hidden></button><div id="sync-${s}-status"></div>`).join('');
		initializeSyncSettings();
	});
	const flip = async (service: string) => {
		const t = document.getElementById(`sync-${service}-toggle`) as HTMLInputElement;
		t.checked = true;
		t.dispatchEvent(new Event('change'));
		// Synchronous, before any await: the request must happen inside the click.
		expect(h.order[0]).toBe('request');
		expect(confirm).not.toHaveBeenCalled();
		await new Promise((r) => setTimeout(r, 0));
		return t;
	};

	it('asks Chrome for access first, in the click, then shows the confirm', async () => {
		await flip('instagram');
		expect(h.order.slice(0, 3)).toEqual(['request', 'confirm', 'send:syncSetEnabled']);
	});
	it('a declined confirm switches back off without enabling', async () => {
		confirm.mockImplementation(() => { h.order.push('confirm'); return false; });
		const t = await flip('instagram');
		expect(h.order).toEqual(['request', 'confirm']);
		expect(t.checked).toBe(false);
	});
	it('a refused permission shows no confirm and stays off', async () => {
		h.grant = false;
		const t = await flip('instagram');
		expect(h.order).toEqual(['request']);
		expect(t.checked).toBe(false);
	});
	it('Medium: request first, then its confirm', async () => {
		await flip('medium');
		expect(h.order.slice(0, 3)).toEqual(['request', 'confirm', 'send:syncSetEnabled']);
		expect(h.lastRequest).toEqual({ origins: ['https://medium.com/*', 'https://*.medium.com/*'] });
	});
	it('Substack has no confirm', async () => {
		await flip('substack');
		expect(h.order.slice(0, 2)).toEqual(['request', 'send:syncSetEnabled']);
	});
});

describe('switch-on request contents', () => {
	beforeEach(() => {
		h.order.length = 0;
		h.grant = true;
		(window as any).confirm = vi.fn(() => true);
		document.body.innerHTML = ['sync-frequency', 'sync-all-now'].map((id) => `<div id="${id}"></div>`).join('')
			+ ['youtube'].map((s) => `<div class="checkbox-container"><input type="checkbox" id="sync-${s}-toggle"/></div><button id="sync-${s}-older"></button><button id="sync-${s}-run" hidden></button><div id="sync-${s}-status"></div>`).join('');
		initializeSyncSettings();
	});
	it('YouTube asks for its origins and the cookies permission', async () => {
		const t = document.getElementById('sync-youtube-toggle') as HTMLInputElement;
		t.checked = true;
		t.dispatchEvent(new Event('change'));
		expect(h.order[0]).toBe('request');
		expect(h.lastRequest).toEqual({ origins: ['https://www.youtube.com/*'], permissions: ['cookies'] });
	});
});

describe('a sync that died while Settings is open', () => {
	it('"Syncing..." goes away by itself, and its buttons work again', async () => {
		vi.useFakeTimers({ now: 1_000_000 });
		const saved: Record<string, unknown> = {
			'sync:alive': { since: 999_000, at: 1_000_000 },
			'sync:schedule': { frequency: 'hourly', defaultV: 2, running: true, lastAttemptAt: 999_500, step: { index: 2, total: 6, name: 'Instagram' } },
			'sync:instagram': { ...emptyState(), enabled: true, running: true, lastAttemptAt: 999_500 },
		};
		const get = vi.mocked(browser.storage.local.get).mockImplementation(async (key: any) => ({ [key]: saved[key] }));
		document.body.innerHTML = '<select id="sync-frequency"></select><button id="sync-all-now"></button><div id="sync-schedule-status"></div>'
			+ '<div class="checkbox-container"><input type="checkbox" id="sync-instagram-toggle"/></div><button id="sync-instagram-older"></button><button id="sync-instagram-run"></button><div id="sync-instagram-status"></div>';
		const text = (id: string) => document.getElementById(id)!.textContent;
		const run = document.getElementById('sync-instagram-run') as HTMLButtonElement;
		try {
			initializeSyncSettings();
			await vi.advanceTimersByTimeAsync(0);
			expect([text('sync-schedule-status'), text('sync-instagram-status'), run.disabled]).toEqual(['2 of 6: Instagram', 'Syncing...', true]);
			await vi.advanceTimersByTimeAsync(90_000);
			expect([text('sync-schedule-status'), text('sync-instagram-status'), run.disabled]).toEqual([CUT_OFF, CUT_OFF, false]);
		} finally {
			get.mockImplementation(async () => ({}));
			vi.useRealTimers();
		}
	});
	it('a row is syncing only while the run that set it is the one that goes on', () => {
		const row = { ...emptyState(), enabled: true, running: true, lastAttemptAt: 500 };
		expect(describeSyncStatus('instagram', row, { since: 400, at: 1000 }, 1000)).toBe('Syncing...');
		expect(describeSyncStatus('instagram', row, { since: 600, at: 1000 }, 1000)).toBe(CUT_OFF);
	});
});
