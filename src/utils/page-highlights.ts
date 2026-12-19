// READ-633: what the reader marked on the page, sent beside the save's text. The server keeps each as a highlight.
// The words are the ones shown on the page: the app looks for them in the text as it shows it.
import { AnyHighlightData, groupHighlights } from './highlighter';

export interface PageHighlight {
	quote: string;
	// The words just before and after it, which pick the right one of a repeated passage.
	prefix?: string;
	suffix?: string;
	note?: string;
}

export interface TextContext {
	prefix: string;
	suffix: string;
}

const FOOTNOTES = 'sup a[href*="#"], a[role="doc-noteref"], a[href*="#cite_note"], .footnote-ref, sup.reference';
const BLOCKS = 'address, article, aside, blockquote, br, dd, div, dl, dt, figcaption, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, td, th, tr, ul';

const bare = (s: string) => s.replace(/\s+/g, '');
const oneSpace = (s: string) => s.replace(/\[\d+\]/g, '').replace(/\s+/g, ' ');

/** A piece of page HTML as the words it shows: footnote marks left out, a space between blocks and cells. */
function shown(html: string): string {
	const body = new DOMParser().parseFromString(html, 'text/html').body;
	body.querySelectorAll('script, style').forEach((el) => el.remove());
	body.querySelectorAll(FOOTNOTES).forEach((el) => (el.closest('sup') ?? el).remove());
	body.querySelectorAll(BLOCKS).forEach((el) => {
		el.before(' ');
		el.after(' ');
	});
	return (body.textContent || '').replace(/\s+/g, ' ').trim();
}

function entry(quote: string, context?: Partial<TextContext>, notes?: string[]): PageHighlight {
	const prefix = oneSpace(context?.prefix ?? '').trimStart();
	const suffix = oneSpace(context?.suffix ?? '').trimEnd();
	return {
		quote,
		...(prefix ? { prefix } : {}),
		...(suffix ? { suffix } : {}),
		...(notes?.length ? { note: notes.join('\n\n') } : {}),
	};
}

/** The stored highlights, then the text selected at save time unless it is one of them. */
export function pageHighlights(highlights: AnyHighlightData[], selectedHtml: string, selectedContext?: TextContext): PageHighlight[] {
	const out = groupHighlights(highlights)
		.map((group) => {
			const first = group[0];
			const last = group[group.length - 1];
			return entry(
				group.map((h) => shown(h.content)).filter(Boolean).join(' '),
				{ prefix: first.type === 'text' ? first.textQuote?.prefix : '', suffix: last.type === 'text' ? last.textQuote?.suffix : '' },
				group.flatMap((h) => h.notes ?? []),
			);
		})
		.filter((h) => h.quote);
	const quote = selectedHtml.trim() ? shown(selectedHtml) : '';
	if (quote) {
		const picked = entry(quote, selectedContext);
		// The same words somewhere else on the page are another highlight.
		const same = (h: PageHighlight, key: 'prefix' | 'suffix') => !h[key] || !picked[key] || bare(h[key]!) === bare(picked[key]!);
		if (!out.some((h) => bare(h.quote) === bare(quote) && same(h, 'prefix') && same(h, 'suffix'))) out.push(picked);
	}
	return out;
}
