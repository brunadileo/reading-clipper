// READ-600: the HTML of a saved page, sent beside its text. The server keeps it as the save's original and reads the
// page from it again later. The same cleaning as the iPhone share sheet (pageHtml in lazyreader
// mobile/ios/App/ShareExtension/GetPageText.js): keep the two in step.

/** A bigger page is sent without its HTML. The server and the iPhone sheet use the same number. */
export const MAX_PAGE_HTML_CHARS = 2_000_000;

const DROP = 'script, style, svg, noscript, iframe, template, link[rel~=stylesheet]';
// What the clipper itself puts on a page: its panel, the highlighter menu and overlays.
const OWN = '#obsidian-clipper-container, .obsidian-highlighter-menu, .obsidian-highlight-overlay, .obsidian-selection-action';

/** The page's HTML without scripts, styles, svg, frames and inline data: images. '' when it is over the cap, and in
 * Reader mode, where the document is the clipper's own page and no longer the site's. Works on a clone, so the page on
 * screen does not change. */
export function cleanPageHtml(doc: Document): string {
	const root = doc.documentElement;
	if (!root || root.classList.contains('obsidian-reader-active')) return '';
	const clone = root.cloneNode(true) as Element;
	clone.querySelectorAll(`${DROP}, ${OWN}`).forEach((el) => el.remove());
	for (const attr of ['src', 'srcset']) {
		clone.querySelectorAll(`[${attr}^='data:']`).forEach((el) => el.removeAttribute(attr));
	}
	const html = clone.outerHTML || '';
	return html.length <= MAX_PAGE_HTML_CHARS ? html : '';
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A page around the HTML of one post (Substack's API answers the post body alone). The background worker has no DOM,
 * so the same tags are taken out by their names. '' for an empty post or one over the cap. */
export function postPageHtml(title: string, bodyHtml: string): string {
	const body = bodyHtml
		.replace(/<(script|style|svg|noscript|iframe|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
		.replace(/\s(?:src|srcset)=(["'])data:[\s\S]*?\1/gi, '')
		.trim();
	if (!body) return '';
	const t = escapeHtml(title);
	const html = `<!doctype html><html><head><title>${t}</title></head><body><article><h1>${t}</h1>${body}</article></body></html>`;
	return html.length <= MAX_PAGE_HTML_CHARS ? html : '';
}
