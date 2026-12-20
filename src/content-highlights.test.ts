// @vitest-environment jsdom
// READ-633: the real path, from the content script's getPageContent to the highlights a save sends.
import { beforeAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ listeners: [] as any[], stored: [] as any[] }));

vi.mock('./utils/browser-polyfill', () => {
	const get = async () => ({ highlights: { [window.location.href]: { url: window.location.href, highlights: h.stored } } });
	return {
		default: {
			runtime: {
				getURL: (p: string) => p,
				sendMessage: async (m: any) => m.action === 'sendMessageToTab'
					? new Promise((resolve) => { for (const l of h.listeners) l(m.message, {}, resolve); })
					: {},
				onMessage: { addListener: (l: any) => h.listeners.push(l), removeListener: () => {} },
			},
			storage: {
				local: { get, set: async () => {} },
				// jsdom never loads the highlighter's stylesheet, which the content script waits for before reading marks.
				sync: { get: async () => ({ highlighter_settings: { alwaysShowHighlights: false } }), set: async () => {} },
				onChanged: { addListener: () => {}, removeListener: () => {} },
			},
			i18n: { getMessage: (k: string) => k },
		},
	};
});

import { extractPageContent } from './utils/content-extractor';
import { pageHighlights } from './utils/page-highlights';

const mark = (id: string, content: string, over: object = {}) =>
	({ type: 'text', id, xpath: '/html/body/article/p', content, startOffset: 0, endOffset: 1, ...over });

const PAGE = `<article><h1>Big title here</h1><p>First paragraph of the post.</p><p>Second paragraph of the post.</p>
<p>Read the docs. Read the docs.</p></article>`;

async function read(select?: () => Range) {
	window.getSelection()!.removeAllRanges();
	if (select) window.getSelection()!.addRange(select());
	const data = await extractPageContent(1);
	return pageHighlights(data!.highlights, data!.selectedHtml, data!.selectedContext);
}
const paragraphs = () => document.querySelectorAll('p');
const range = (from: Node, a: number, to: Node, b: number) => {
	const r = document.createRange();
	r.setStart(from, a);
	r.setEnd(to, b);
	return r;
};

beforeAll(async () => {
	document.body.innerHTML = PAGE;
	h.stored = [
		mark('1700000000000_tx_0', '<p>First paragraph of the post.</p>', { groupId: 'g', notes: ['mine'] }),
		mark('1700000000000_tx_1', '<p>Second paragraph of the post.</p>', { groupId: 'g' }),
		mark('1700000000001', '<p>A claim<sup id="cite_ref-1"><a href="#cite_note-1">[1]</a></sup> with <em>stress_marks*</em>.</p><table><tbody><tr><th>Name</th><td>Value</td></tr></tbody></table>'),
	];
	await import('./content');
	await new Promise((r) => setTimeout(r, 50));
});

describe('highlights from the page (READ-633)', () => {
	it('keeps a mark over two paragraphs as one, with its note, also when they are selected', async () => {
		const a = paragraphs()[0];
		const b = paragraphs()[1];
		const out = await read(() => range(a.firstChild!, 0, b.firstChild!, b.textContent!.length));
		expect(out[0]).toMatchObject({ quote: 'First paragraph of the post. Second paragraph of the post.', note: 'mine' });
		expect(out).toHaveLength(2);
	});
	it('sends the words as shown: no footnote mark, no code, no table pipes', async () => {
		const out = await read();
		expect(out[1].quote).toBe('A claim with stress_marks*. Name Value');
	});
	it('sends the words around a selection, so a repeated passage is found where it was marked', async () => {
		const p = paragraphs()[2].firstChild!;
		const out = await read(() => range(p, 15, p, 29));
		expect(out[out.length - 1]).toEqual({ quote: 'Read the docs.', prefix: 'Read the docs. ' });
	});
	it('keeps an H1 selected with the text under it', async () => {
		const title = document.querySelector('h1')!.firstChild!;
		const a = paragraphs()[0].firstChild!;
		const out = await read(() => range(title, 0, a, 28));
		expect(out[out.length - 1].quote).toBe('Big title here First paragraph of the post.');
	});
});

describe('the article as markdown', () => {
	it('comes only when it is asked for, made in the page', async () => {
		const ask = (more: object) => new Promise<any>((resolve) => { for (const l of h.listeners) l({ action: 'getPageContent', ...more }, {}, resolve); });
		expect((await ask({})).markdown).toBeUndefined();
		// Whoever reads a page in the background checks this address before the text is used.
		expect((await ask({ scrollToLoad: true })).pageUrl).toBe(document.URL);
		const { content, markdown } = await ask({ asMarkdown: true });
		expect(content).toContain('<p>First paragraph of the post.</p>');
		expect(markdown).toContain('First paragraph of the post.\n\nSecond paragraph of the post.');
	});
});
