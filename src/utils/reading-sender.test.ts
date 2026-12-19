import { describe, it, expect, vi } from 'vitest';
import { MAX_PAGE_HTML_CHARS } from './page-html';
import { buildReadingCaptureBody, captureWithToken, postCapture, fitReadingText, MAX_READING_TEXT_BYTES, READING_TEXT_CUT_NOTE } from './reading-sender';

describe('buildReadingCaptureBody', () => {
	it('maps title and site name, keeps url as given', () => {
		const body = buildReadingCaptureBody({
			url: 'https://example.com/article',
			title: 'My Article',
			siteName: 'Example Site',
			text: 'Some article body text.',
		});

		expect(body).toEqual({
			url: 'https://example.com/article',
			title: 'My Article',
			site_name: 'Example Site',
			text: 'Some article body text.',
		});
	});

	it('drops the text key entirely when the body is empty', () => {
		const body = buildReadingCaptureBody({
			url: 'https://example.com/article',
			title: 'My Article',
			siteName: 'Example Site',
			text: '',
		});

		expect(body).not.toHaveProperty('text');
	});

	it('drops the text key when the body is whitespace only', () => {
		const body = buildReadingCaptureBody({
			url: 'https://example.com/article',
			title: 'My Article',
			siteName: 'Example Site',
			text: '   \n\t  ',
		});

		expect(body).not.toHaveProperty('text');
	});

	it('keeps an article that opens with a --- rule whole', () => {
		const text = '---\nOpening section.\n\n---\n\nThe rest of the article.';

		const body = buildReadingCaptureBody({
			url: 'https://example.com/article',
			title: 'My Article',
			siteName: 'Example Site',
			text,
		});

		expect(body.text).toBe(text);
	});
});

describe('buildReadingCaptureBody note (READ-399)', () => {
	const base = { url: 'https://example.com/a', title: 'T', siteName: 'S', text: 'body' };

	it('sends the note as typed, line breaks kept', () => {
		expect(buildReadingCaptureBody({ ...base, note: 'line one\n\nline two' }).note).toBe('line one\n\nline two');
	});

	it('leaves the note out when missing, empty, whitespace or not a string', () => {
		expect(buildReadingCaptureBody(base)).not.toHaveProperty('note');
		expect(buildReadingCaptureBody({ ...base, note: undefined })).not.toHaveProperty('note');
		expect(buildReadingCaptureBody({ ...base, note: '' })).not.toHaveProperty('note');
		expect(buildReadingCaptureBody({ ...base, note: ' \n\t ' })).not.toHaveProperty('note');
		expect(buildReadingCaptureBody({ ...base, note: 5 as unknown as string })).not.toHaveProperty('note');
		expect(buildReadingCaptureBody({ ...base, note: null as unknown as string })).not.toHaveProperty('note');
	});

	it('keeps 10,000 characters and cuts the 10,001st, counting emoji as one', () => {
		expect(buildReadingCaptureBody({ ...base, note: 'a'.repeat(10000) }).note).toHaveLength(10000);
		expect(buildReadingCaptureBody({ ...base, note: 'a'.repeat(10001) }).note).toHaveLength(10000);
		const emoji = buildReadingCaptureBody({ ...base, note: '\u{1F600}'.repeat(10001) }).note!;
		expect(Array.from(emoji)).toHaveLength(10000);
	});

	it('passes unicode and markup through as plain text', () => {
		const note = '<script>alert(1)</script> caf\u00e9 \u65e5\u672c\u8a9e';
		expect(buildReadingCaptureBody({ ...base, note }).note).toBe(note);
	});

	it('does not touch the other fields', () => {
		const body = buildReadingCaptureBody({ ...base, note: 'n', via: 'chrome-clipper' });
		expect(body).toEqual({ url: base.url, title: 'T', site_name: 'S', text: 'body', via: 'chrome-clipper', note: 'n' });
	});
});

describe('fitReadingText', () => {
	const bytes = (s: string) => new TextEncoder().encode(s).length;

	it('leaves text under the limit untouched', () => {
		const text = 'Short article.';
		expect(fitReadingText(text)).toBe(text);
	});

	it('cuts a long article to the limit and adds the note', () => {
		const text = 'word '.repeat(Math.ceil(MAX_READING_TEXT_BYTES / 5) + 1000);
		const fitted = fitReadingText(text);
		expect(bytes(fitted)).toBeLessThanOrEqual(MAX_READING_TEXT_BYTES);
		expect(fitted.endsWith(READING_TEXT_CUT_NOTE)).toBe(true);
		expect(text.startsWith(fitted.slice(0, -READING_TEXT_CUT_NOTE.length))).toBe(true);
	});

	it('counts bytes, so accented and multi-byte text stays under the limit whole-character', () => {
		const text = 'ação 日本語 '.repeat(Math.ceil(MAX_READING_TEXT_BYTES / 5));
		const fitted = fitReadingText(text);
		expect(bytes(fitted)).toBeLessThanOrEqual(MAX_READING_TEXT_BYTES);
		expect(fitted).not.toContain('�');
	});

	it('cuts at a paragraph end when one is near the limit', () => {
		const paragraph = 'x'.repeat(999) + '\n\n';
		const fitted = fitReadingText(paragraph.repeat(Math.ceil(MAX_READING_TEXT_BYTES / 1000) + 5));
		const body = fitted.slice(0, -READING_TEXT_CUT_NOTE.length);
		expect(body.endsWith('x')).toBe(true);
		expect(body.length % 1001).toBe(999);
	});

	it('finds paragraph breaks that carry spaces, as defuddle writes them', () => {
		const paragraph = 'y'.repeat(997) + '  \n  \n';
		const fitted = fitReadingText(paragraph.repeat(Math.ceil(MAX_READING_TEXT_BYTES / 1000) + 5));
		const body = fitted.slice(0, -READING_TEXT_CUT_NOTE.length);
		expect(body.endsWith('y')).toBe(true);
	});

	it('buildReadingCaptureBody sends the cut text', () => {
		const body = buildReadingCaptureBody({
			url: 'https://example.com/long',
			title: 'Long',
			siteName: 'Example',
			text: 'word '.repeat(Math.ceil(MAX_READING_TEXT_BYTES / 5) + 1000),
		});
		expect(bytes(body.text!)).toBeLessThanOrEqual(MAX_READING_TEXT_BYTES);
	});
});

describe('source and postCapture', () => {
	it('adds source only when given', () => {
		const base = { url: 'https://a.test/p/x', title: 'T', siteName: 'S', text: 'body' };
		expect(buildReadingCaptureBody(base)).not.toHaveProperty('source');
		expect(buildReadingCaptureBody({ ...base, source: 'substack' }).source).toBe('substack');
	});

	it('adds via only when given, and popup and sync bodies carry the right channel (READ-200)', () => {
		const base = { url: 'https://a.test/p/x', title: 'T', siteName: 'S', text: 'body' };
		expect(buildReadingCaptureBody(base)).not.toHaveProperty('via');
		const popup = buildReadingCaptureBody({ ...base, via: 'chrome-clipper' });
		expect(popup.via).toBe('chrome-clipper');
		expect(popup).not.toHaveProperty('source');
		// The sync bodies keep source for a server that predates via.
		for (const service of ['substack', 'instagram'] as const) {
			const sync = buildReadingCaptureBody({ ...base, source: service, via: `${service}-saved` });
			expect(sync.source).toBe(service);
			expect(sync.via).toBe(`${service}-saved`);
		}
	});

	it('posts with the token header and returns status and data', async () => {
		let seen: any;
		const fetchFn = (async (url: string, init: any) => {
			seen = { url, init };
			return { ok: true, status: 200, json: async () => ({ id: 'abc', created: true }) } as any;
		}) as any;
		const r = await postCapture({ url: 'https://a.test', title: '', site_name: '' }, 'https://cap.test/capture', 'secret-token', fetchFn);
		expect(r).toMatchObject({ ok: true, status: 200, data: { id: 'abc' } });
		expect(seen.init.headers['x-reader-token']).toBe('secret-token');
		expect(await postCapture({ url: 'u', title: '', site_name: '' }, 'https://cap.test', '')).toMatchObject({ ok: false, status: 401 });
	});
});

describe('captureWithToken (no silent reconnect)', () => {
	const body = { url: 'https://example.com/a', title: 'T', site_name: 'example.com' };
	// Anything that could open a tab or read a session would go through these.
	const tabsCreate = vi.fn();
	(globalThis as any).chrome = { tabs: { create: tabsCreate }, scripting: { executeScript: vi.fn() } };

	it('no token: not-connected, no request, no tab', async () => {
		const fetchFn = vi.fn();
		const r = await captureWithToken(body, 'https://lazyreader.app/api/capture', undefined, fetchFn as any);
		expect(r).toEqual({ ok: false, status: 401, error: 'not-connected' });
		expect(fetchFn).not.toHaveBeenCalled();
		expect(tabsCreate).not.toHaveBeenCalled();
	});
	it('a 401 from the server: not-connected after exactly one request, no tab', async () => {
		const fetchFn = vi.fn(async () => new Response('{"error":"Unauthorized"}', { status: 401 }));
		const r = await captureWithToken(body, 'https://lazyreader.app/api/capture', 'a1b2c3d4e5f60718293a4b5c', fetchFn as any);
		expect(r).toEqual({ ok: false, status: 401, error: 'not-connected' });
		expect(fetchFn).toHaveBeenCalledTimes(1);
		expect(tabsCreate).not.toHaveBeenCalled();
	});
	it('a good save passes through', async () => {
		const fetchFn = vi.fn(async () => new Response('{"id":"x"}', { status: 200 }));
		const r = await captureWithToken(body, 'https://lazyreader.app/api/capture', 'a1b2c3d4e5f60718293a4b5c', fetchFn as any);
		expect(r.ok).toBe(true);
	});
});

describe('buildReadingCaptureBody tags and social sources (READ-581)', () => {
	const base = { url: 'https://x.com/a/status/1', title: 't', siteName: 'X', text: 'hello' };
	it('sends folder or collection names as tags, trimmed, without repeats, at most 5', () => {
		const body = buildReadingCaptureBody({ ...base, source: 'x', via: 'x-saved', tags: [' AI ', 'AI', '', 'b', 'c', 'd', 'e', 'f'] });
		expect(body.tags).toEqual(['AI', 'b', 'c', 'd', 'e']);
		expect(body.source).toBe('x');
		expect(body.via).toBe('x-saved');
	});
	it('leaves tags out when there are none', () => {
		expect('tags' in buildReadingCaptureBody({ ...base, tags: [] })).toBe(false);
		expect('tags' in buildReadingCaptureBody({ ...base, tags: ['  '] })).toBe(false);
		expect('tags' in buildReadingCaptureBody(base)).toBe(false);
	});
});

describe('buildReadingCaptureBody page HTML and part (READ-600)', () => {
	const base = { url: 'https://example.com/a', title: 't', siteName: 's', text: 'hello' };
	it('sends the page HTML beside the text', () => {
		const body = buildReadingCaptureBody({ ...base, html: '<html><body>hello</body></html>' });
		expect(body.html).toBe('<html><body>hello</body></html>');
		expect(body.html_cleaned).toBe(1);
		expect(body.text).toBe('hello');
	});
	it('over the cap or empty: no html, the save still has its text', () => {
		const big = buildReadingCaptureBody({ ...base, html: 'a'.repeat(MAX_PAGE_HTML_CHARS + 1) });
		expect('html' in big).toBe(false);
		expect(big.text).toBe('hello');
		expect('html' in buildReadingCaptureBody({ ...base, html: '' })).toBe(false);
		expect('html_cleaned' in big || 'html_cleaned' in buildReadingCaptureBody(base)).toBe(false);
		expect('html' in buildReadingCaptureBody(base)).toBe(false);
	});
	it('says text_part only for a part, and only with text', () => {
		expect(buildReadingCaptureBody({ ...base, textPart: true }).text_part).toBe(true);
		expect('text_part' in buildReadingCaptureBody({ ...base, textPart: false })).toBe(false);
		expect('text_part' in buildReadingCaptureBody({ ...base, text: ' ', textPart: true })).toBe(false);
	});
});

describe('postCapture without the page HTML (READ-600)', () => {
	const body = { url: 'https://example.com/a', title: 'T', site_name: 'S', text: 'hello', html: '<p>hello</p>', html_cleaned: 1 as const };
	const answers = (...list: Array<number | Error>) => vi.fn(async (_url: any, _init?: any) => {
		const a = list.shift() ?? 200;
		if (a instanceof Error) throw a;
		return new Response('{}', { status: a });
	});
	const sentBodies = (f: ReturnType<typeof answers>) => f.mock.calls.map((c) => JSON.parse(c[1].body));
	it.each([[546], [502], [new TypeError('Failed to fetch')]])('after %s it goes once more without it', async (bad) => {
		const f = answers(bad as any, 200);
		expect((await postCapture(body, 'https://lazyreader.app/api/capture', 't', f as any)).ok).toBe(true);
		const [first, second] = sentBodies(f);
		expect(first).toMatchObject({ html: '<p>hello</p>', html_cleaned: 1 });
		expect(second).toEqual({ url: body.url, title: 'T', site_name: 'S', text: 'hello' });
	});
	it('once only, and not for an answer about the save itself', async () => {
		const down = answers(500, 500, 200);
		expect((await postCapture(body, 'https://lazyreader.app/api/capture', 't', down as any)).status).toBe(500);
		expect(down).toHaveBeenCalledTimes(2);
		for (const status of [200, 400, 401, 429]) {
			const f = answers(status);
			await postCapture(body, 'https://lazyreader.app/api/capture', 't', f as any);
			expect(f, String(status)).toHaveBeenCalledTimes(1);
		}
		const plain = answers(500);
		await postCapture({ ...body, html: undefined }, 'https://lazyreader.app/api/capture', 't', plain as any);
		expect(plain).toHaveBeenCalledTimes(1);
	});
});

describe('highlights (READ-633)', () => {
	const base = { url: 'https://a.example', title: 'A', siteName: '', text: 'x' };
	it('go beside the whole text, and are left out when there are none', () => {
		const body = buildReadingCaptureBody({ ...base, highlights: [{ quote: 'x' }] });
		expect(body).toMatchObject({ text: 'x', highlights: [{ quote: 'x' }] });
		expect(body.text_part).toBeUndefined();
		expect(buildReadingCaptureBody({ ...base, highlights: [] })).not.toHaveProperty('highlights');
	});
});

describe('a post sent again for its pictures (READ-632)', () => {
	it('is marked in the capture body, and only then', () => {
		const post = { url: 'https://x.com/a/status/1', title: 't', siteName: 'X', text: '' };
		expect(buildReadingCaptureBody({ ...post, resend: true }).resend).toBe(true);
		expect('resend' in buildReadingCaptureBody(post)).toBe(false);
	});
});
