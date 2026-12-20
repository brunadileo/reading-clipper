import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { appConnected, askThroughApp, captureThroughApp, IS_SAFARI_APP } from './safari-app';
import { waitingApi } from './waiting-api';

const body = { url: 'https://example.com/a', title: 'A', site_name: 'Example', text: '# A', note: 'mine', via: 'chrome-clipper' as const };

describe('captureThroughApp (READ-383)', () => {
	it('hands the page to the app and gives its answer back', async () => {
		const answer = { ok: true, status: 200, data: { id: '1', readUrl: 'https://lazyreader.app/item/1' } };
		const send = vi.fn(async () => answer);
		expect(await captureThroughApp(body, send)).toEqual(answer);
		expect(send).toHaveBeenCalledWith({ type: 'save', url: body.url, title: 'A', siteName: 'Example', text: '# A', note: 'mine' });
	});
	it('leaves out an empty text and note, so the server reads the page itself', async () => {
		const send = vi.fn(async (_message: Record<string, unknown>) => ({ ok: true }));
		await captureThroughApp({ url: body.url, title: 'A', site_name: '' }, send);
		expect(send.mock.calls[0][0]).toEqual({ type: 'save', url: body.url, title: 'A', siteName: '' });
	});
	it('hands over the page HTML and the part flag (READ-600)', async () => {
		const send = vi.fn(async (_message: Record<string, unknown>) => ({ ok: true }));
		await captureThroughApp({ ...body, html: '<p>a</p>', html_cleaned: 1, text_part: true }, send);
		expect(send).toHaveBeenCalledTimes(1);
		expect(send.mock.calls[0][0]).toMatchObject({ html: '<p>a</p>', htmlCleaned: 1, textPart: true, text: '# A' });
	});
	it('hands over the highlights (READ-633)', async () => {
		const send = vi.fn(async (_message: Record<string, unknown>) => ({ ok: true }));
		await captureThroughApp({ ...body, highlights: [{ quote: 'a', note: 'n' }] }, send);
		expect(send.mock.calls[0][0]).toMatchObject({ highlights: [{ quote: 'a', note: 'n' }] });
	});
	it('a message Safari refuses goes again without the HTML (READ-600)', async () => {
		const send = vi.fn(async (message: Record<string, unknown>) => {
			if ('html' in message) throw new Error('too big');
			return { ok: true, status: 200 };
		});
		expect(await captureThroughApp({ ...body, html: '<p>a</p>' }, send)).toEqual({ ok: true, status: 200 });
		expect(send).toHaveBeenCalledTimes(2);
		expect(send.mock.calls[1][0]).toMatchObject({ type: 'save', text: '# A', note: 'mine' });
	});
	it('a server error goes again without the HTML, a refused link or sign-in does not (READ-600)', async () => {
		const page = { ...body, html: '<p>a</p>' };
		const down = vi.fn(async (message: Record<string, unknown>) => ('html' in message ? { ok: false, error: 'Server error 546.' } : { ok: true, status: 200 }));
		expect((await captureThroughApp(page, down)).ok).toBe(true);
		expect(down).toHaveBeenCalledTimes(2);
		for (const status of [400, 401]) {
			const refused = vi.fn(async () => ({ ok: false, status, error: 'no' }));
			expect((await captureThroughApp(page, refused)).status).toBe(status);
			expect(refused).toHaveBeenCalledTimes(1);
		}
	});
	it('passes not-connected on', async () => {
		const answer = { ok: false, status: 401, error: 'not-connected' };
		expect(await captureThroughApp(body, async () => answer)).toEqual(answer);
	});
	it.each([undefined, null, {}, { echo: 1 }])('treats %j as no answer', async (reply) => {
		expect((await captureThroughApp(body, async () => reply)).ok).toBe(false);
	});
	it('never throws', async () => {
		expect(await captureThroughApp(body, async () => { throw new Error('gone'); })).toEqual({ ok: false, error: 'gone' });
	});
});

describe('appConnected (READ-383)', () => {
	it.each([true, false])('says %s', async (connected) => {
		expect(await appConnected(async () => ({ connected }))).toBe(connected);
	});
	it('throws without an answer', async () => {
		await expect(appConnected(async () => undefined)).rejects.toThrow();
	});
});

describe('waiting saves through the app', () => {
	const asked = (reply: (message: any) => unknown) => {
		const sent: any[] = [];
		return { sent, api: waitingApi(askThroughApp(async (message) => { sent.push(message); return reply(message); })) };
	};
	it('asks for the list and hands over a text, each as a message with the body the server takes', async () => {
		const { sent, api } = asked((m) => ({ ok: true, status: 200, data: m.type === 'waiting' ? { items: [{ id: 'a', url: 'https://example.com/a' }] } : { ok: true, outcome: 'members_only' } }));
		expect((await api.list({ codes: ['needs_text'], skip: ['b'] })).items).toEqual([{ id: 'a', url: 'https://example.com/a', title: '', created_at: undefined, code: 'needs_text' }]);
		expect(await api.provideText('a', 'Text', 'Title', undefined, '<p>a</p>')).toMatchObject({ ok: true, outcome: 'members_only' });
		await api.markUnreadable('a');
		expect(sent).toEqual([
			{ type: 'waiting', body: { codes: ['needs_text'], skip: ['b'] } },
			{ type: 'provide', body: { item_id: 'a', text: 'Text', title: 'Title', html: '<p>a</p>', html_cleaned: 1 } },
			{ type: 'provide', body: { item_id: 'a', outcome: 'unreadable' } },
		]);
	});
	it('a page that is too much for the message or the server goes again as text only', async () => {
		for (const fail of [() => { throw new Error('too big'); }, () => ({ ok: false, status: 503, error: 'down' })]) {
			const { sent, api } = asked((m) => ('html' in m.body ? fail() : { ok: true, status: 200, data: {} }));
			expect((await api.provideText('a', 'Text', '', undefined, '<p>a</p>')).ok).toBe(true);
			expect(sent.map((m) => 'html' in m.body)).toEqual([true, false]);
		}
	});
	it('passes a refusal on with its status, and an app without an answer has none', async () => {
		expect(await asked(() => ({ ok: false, status: 401, error: 'not-connected' })).api.list()).toEqual({ ok: false, status: 401, items: [], error: 'not-connected' });
		expect((await asked(() => undefined).api.list()).status).toBeUndefined();
		const { sent, api } = asked(() => ({ ok: true }));
		expect((await api.provideFeedText('f', 'x')).ok).toBe(false);
		expect(sent).toEqual([]);
	});
});

describe('the Safari build (READ-383)', () => {
	const manifest = JSON.parse(readFileSync(new URL('../manifest.safari.json', import.meta.url), 'utf8'));

	it('is off in tests and the other builds', () => {
		expect(IS_SAFARI_APP).toBe(false);
	});
	it('can talk to the app and reads a page only when the user opens it there', () => {
		expect(manifest.permissions).toContain('nativeMessaging');
		expect(manifest.permissions).toContain('activeTab');
		expect(manifest.host_permissions).toBeUndefined();
		expect(manifest.content_scripts).toBeUndefined();
	});
	it('the Mac gets the same with a timer, every website and a script on lazyreader.app, and nothing else', () => {
		const mac = JSON.parse(readFileSync(new URL('../manifest.safari-mac.json', import.meta.url), 'utf8'));
		const { host_permissions, content_scripts, browser_specific_settings, permissions, ...rest } = mac;
		const { permissions: phone, ...same } = manifest;
		expect(rest).toEqual(same);
		expect(permissions.filter((p: string) => !phone.includes(p))).toEqual(['alarms']);
		expect(phone.every((p: string) => permissions.includes(p))).toBe(true);
		expect(host_permissions).toEqual(['https://*/*', 'http://*/*']);
		expect(content_scripts).toEqual([{ matches: ['https://lazyreader.app/*'], js: ['lazyreader-relay.js'], run_at: 'document_start' }]);
		// Earlier versions have no storage.session, which remembers the tab that is open.
		expect(browser_specific_settings).toEqual({ safari: { strict_min_version: '16.4' } });
	});
	it('has no settings page, so there is no second sign-in', () => {
		expect(manifest.options_ui).toBeUndefined();
	});
});
