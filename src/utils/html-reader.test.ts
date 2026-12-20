// @vitest-environment jsdom
// The two ways the background reads HTML give the same text: Firefox in place, the
// others through the offscreen document.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as inPlace from './html-reader.firefox';

const URL_ = 'https://news.example.com/story';
const PARAGRAPH = 'The council voted on Tuesday to keep the old bridge open for another ten years. '.repeat(8);
const PAGE = `<!doctype html><html><head><title>The old bridge stays</title><script>track()</script></head>
<body><nav><a href="/">Home</a></nav><article><h1>The old bridge stays</h1><p>${PARAGRAPH}</p><p>${PARAGRAPH}<a href="/map">The map</a></p></article></body></html>`;

describe('reading HTML in the background page (Firefox)', () => {
	it('gives the article as markdown, with its title, full links and the cleaned page', async () => {
		const page = await inPlace.extractHtml(PAGE, URL_);
		expect(page.title).toBe('The old bridge stays');
		expect(page.text).toContain('The council voted on Tuesday');
		expect(page.text).toContain('[The map](https://news.example.com/map)');
		expect(page.pageHtml).toContain('<article>');
		expect(page.pageHtml).not.toContain('track()');
	});
	it('turns the HTML a content script returned into markdown', async () => {
		expect(await inPlace.contentToMarkdown('<h2>Why</h2><p>It is <strong>safe</strong>.</p>', URL_)).toBe('## Why\n\nIt is **safe**.');
	});
});

describe('both ways give the same answer', () => {
	let open = false;
	beforeEach(async () => {
		vi.resetModules();
		let onMessage: (request: unknown, sender: unknown, reply: (r: unknown) => void) => unknown = () => undefined;
		vi.stubGlobal('chrome', {
			runtime: {
				onMessage: { addListener: (fn: typeof onMessage) => { onMessage = fn; } },
				getContexts: async () => (open ? [{}] : []),
				sendMessage: (message: unknown) => new Promise((reply) => onMessage(message, {}, reply)),
			},
			offscreen: { createDocument: async () => { open = true; }, closeDocument: async () => { open = false; } },
		});
		await import('../offscreen');
	});
	afterEach(() => vi.unstubAllGlobals());

	it('for a page and for article HTML, and the document is closed at the end', async () => {
		const offscreen = await import('./html-reader');
		expect(await offscreen.extractHtml(PAGE, URL_)).toEqual(await inPlace.extractHtml(PAGE, URL_));
		const html = '<p>One <em>two</em></p>';
		expect(await offscreen.contentToMarkdown(html, URL_)).toBe(await inPlace.contentToMarkdown(html, URL_));
		expect(open).toBe(true);
		await offscreen.releaseHtmlReader();
		expect(open).toBe(false);
	});
});
