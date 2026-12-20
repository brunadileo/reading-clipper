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

async function open(opts: { permissions?: string[]; enabled?: boolean | null; allowed?: boolean; grants?: boolean; saves?: boolean } = {}) {
	const did: unknown[] = [];
	let allowed = opts.allowed ?? false;
	document.body.innerHTML = new DOMParser().parseFromString(popup, 'text/html').body.innerHTML;
	Object.assign(h.api, {
		i18n: { getMessage: (key: string) => texts[key].message },
		storage: { local: { get: async (key: string) => ({ [key]: { enabled: opts.enabled ?? null } }) } },
		permissions: {
			contains: async () => allowed,
			request: async (what: unknown) => { did.push(what); allowed = opts.grants ?? false; return allowed; },
		},
		runtime: { sendMessage: async (m: unknown) => { did.push(m); return { ok: opts.saves ?? true }; } },
	});
	vi.stubGlobal('chrome', { runtime: { getManifest: () => ({ permissions: opts.permissions ?? ['alarms'] }) } });
	await (await import('./safari-finish-row')).showSafariFinishRow();
	return did;
}
const press = async () => { toggle().click(); await new Promise((r) => setTimeout(r, 0)); };

beforeEach(() => { vi.resetModules(); vi.stubGlobal('SAFARI_APP', true); });
afterEach(() => vi.unstubAllGlobals());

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
		await open({ enabled: true });
		expect([toggle().checked, line()]).toEqual([true, texts.finishRowNeedsAccess.message]);
		await open({ enabled: false, allowed: true });
		expect(toggle().checked).toBe(false);
	});
	it('turned on, it asks for every website and tells the background', async () => {
		const did = await open({ grants: true });
		await press();
		expect(did).toEqual([{ origins: ['https://*/*', 'http://*/*'] }, { action: 'finishSetEnabled', enabled: true }]);
		expect(line()).toBe(texts.finishRowHow.message);
	});
	it('on without access, it says where to give it', async () => {
		await open({ grants: false });
		await press();
		expect([toggle().checked, line()]).toEqual([true, texts.finishRowNeedsAccess.message]);
	});
	it('turned off, it asks for nothing', async () => {
		const did = await open({ enabled: true, allowed: true });
		await press();
		expect(did).toEqual([{ action: 'finishSetEnabled', enabled: false }]);
	});
	it('goes back when the choice was not kept', async () => {
		await open({ saves: false });
		await press();
		expect(toggle().checked).toBe(false);
	});
});
