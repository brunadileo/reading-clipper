// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ api: {} as any }));
vi.mock('../utils/browser-polyfill', () => ({ default: h.api }));

const popup = readFileSync(resolve(__dirname, '../popup.html'), 'utf8');
const texts = JSON.parse(readFileSync(resolve(__dirname, '../_locales/en/messages.json'), 'utf8'));
const row = () => document.getElementById('finish-row')!;
const toggle = () => document.getElementById('finish-row-switch') as HTMLInputElement;
const line = () => document.getElementById('finish-row-line')!.textContent;

const marks: string[] = [];

async function open(opts: { permissions?: string[]; enabled?: boolean | null; allowed?: boolean; grants?: boolean; saves?: boolean; told?: boolean } = {}) {
	const did: unknown[] = [];
	const local: Record<string, any> = { 'finish:waiting': { enabled: opts.enabled ?? null }, ...(opts.told === false ? {} : { 'finish:toldAt': 1 }) };
	marks.length = 0;
	let allowed = opts.allowed ?? false;
	document.body.innerHTML = new DOMParser().parseFromString(popup, 'text/html').body.innerHTML;
	Object.assign(h.api, {
		i18n: { getMessage: (key: string) => texts[key].message },
		storage: { local: { get: async (key: string) => ({ [key]: local[key] }), set: async (v: object) => { Object.assign(local, v); } } },
		action: { setBadgeText: async ({ text }: { text: string }) => { marks.push(text); } },
		permissions: {
			contains: async () => allowed,
			request: async (what: unknown) => { did.push(what); allowed = opts.grants ?? false; return allowed; },
		},
		runtime: { sendMessage: async (m: any) => { did.push(m); if (opts.saves ?? true) local['finish:waiting'] = { enabled: m.enabled }; return { ok: opts.saves ?? true }; } },
	});
	vi.stubGlobal('chrome', { runtime: { getManifest: () => ({ permissions: opts.permissions ?? ['alarms'] }) } });
	await (await import('./safari-finish-row')).showSafariFinishRow();
	return did;
}
const press = async () => { toggle().click(); await new Promise((r) => setTimeout(r, 0)); };

beforeEach(() => { vi.resetModules(); vi.stubGlobal('SAFARI_APP', true); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('the popup row in Safari on the Mac', () => {
	it('is not there on the iPhone and iPad', async () => {
		await open({ permissions: [] });
		expect(row().hidden).toBe(true);
	});
	it('untouched, it is on once every website is allowed, and off before that', async () => {
		await open();
		expect([row().hidden, toggle().checked, line()]).toEqual([false, false, texts.finishRowHow.message]);
		await open({ allowed: true });
		expect([toggle().checked, line()]).toEqual([true, texts.finishRowHow.message]);
	});
	it('touched, it stays as it was left', async () => {
		await open({ enabled: true, allowed: true });
		expect([toggle().checked, line()]).toEqual([true, texts.finishRowHow.message]);
		await open({ enabled: false, allowed: true });
		expect(toggle().checked).toBe(false);
	});
	it('turned on but without access it shows off, because nothing runs, and says what to allow', async () => {
		await open({ enabled: true });
		expect([toggle().checked, line()]).toEqual([false, texts.finishRowNeedsAccess.message]);
	});
	const toldAt = async () => (await h.api.storage.local.get('finish:toldAt'))['finish:toldAt'];
	it('says once that it is on and opens tabs, and takes the mark off the button', async () => {
		vi.useFakeTimers();
		await open({ allowed: true, told: false });
		expect([toggle().checked, line(), marks]).toEqual([true, texts.finishRowNotice.message, ['']]);
		// Not read yet: a popup that closes itself after a save is gone within 1.5 s.
		await vi.advanceTimersByTimeAsync(4000);
		expect(await toldAt()).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1000);
		expect(await toldAt()).toBeGreaterThan(1);
		vi.useRealTimers();
		await (await import('./safari-finish-row')).showSafariFinishRow();
		expect(line()).toBe(texts.finishRowHow.message);
	});
	it('counts as read at once when she points at the row or reaches it with the keyboard', async () => {
		for (const event of ['pointerenter', 'focusin']) {
			await open({ allowed: true, told: false });
			row().dispatchEvent(new Event(event));
			await new Promise((r) => setTimeout(r, 0));
			expect(await toldAt()).toBeGreaterThan(1);
		}
	});
	it('never in a popup that the quick clip opened', async () => {
		vi.useFakeTimers();
		await open({ allowed: true, told: false });
		(await import('./safari-finish-row')).popupForQuickClip();
		row().dispatchEvent(new Event('pointerenter'));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await toldAt()).toBeUndefined();
		vi.useRealTimers();
	});
	it('without access it has not told yet: the switch showed off', async () => {
		vi.useFakeTimers();
		await open({ told: false });
		row().dispatchEvent(new Event('pointerenter'));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await toldAt()).toBeUndefined();
		vi.useRealTimers();
	});
	it('turned on, it asks for every website and tells the background', async () => {
		const did = await open({ grants: true });
		await press();
		expect(did).toEqual([{ origins: ['https://*/*', 'http://*/*'] }, { action: 'finishSetEnabled', enabled: true }]);
		expect(line()).toBe(texts.finishRowHow.message);
	});
	it('turned on and access refused: it goes back to off and says where to give it', async () => {
		await open({ grants: false });
		await press();
		expect([toggle().checked, line()]).toEqual([false, texts.finishRowNeedsAccess.message]);
	});
	it('turned off, it asks for nothing', async () => {
		const did = await open({ enabled: true, allowed: true });
		await press();
		expect(did).toEqual([{ action: 'finishSetEnabled', enabled: false }]);
	});
	it('goes back when the choice was not kept', async () => {
		await open({ saves: false, enabled: false, grants: true });
		await press();
		expect(toggle().checked).toBe(false);
	});
});
