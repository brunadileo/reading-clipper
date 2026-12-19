// READ-633: what the reader marked on the page, sent beside the save's text. The server keeps each as a highlight.
import { createMarkdownContent } from 'defuddle/full';
import { collapseGroupsForExport, AnyHighlightData } from './highlighter';

export interface PageHighlight {
	quote: string;
	note?: string;
}

const bare = (s: string) => s.replace(/\s+/g, '');

/** The stored highlights, then the text selected at save time unless it is one of them. */
export function pageHighlights(highlights: AnyHighlightData[], selectedHtml: string, url: string): PageHighlight[] {
	const out: PageHighlight[] = collapseGroupsForExport(highlights, (c) => createMarkdownContent(c, url))
		.map((h) => ({ quote: h.text.trim(), ...(h.notes?.length ? { note: h.notes.join('\n\n') } : {}) }))
		.filter((h) => h.quote);
	const selected = selectedHtml.trim() ? createMarkdownContent(selectedHtml, url).trim() : '';
	if (selected && !out.some((h) => bare(h.quote) === bare(selected))) out.push({ quote: selected });
	return out;
}
