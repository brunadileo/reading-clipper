// READ-600: the HTML of a saved page, sent beside its text. The server keeps it as the save's original and reads the
// page from it again later. The same cleaning as the iPhone share sheet (pageHtml in lazyreader
// mobile/ios/App/ShareExtension/GetPageText.js): keep the two in step.

/** A bigger page is sent without its HTML. The server and the iPhone sheet use the same number. */
export const MAX_PAGE_HTML_CHARS = 2_000_000;

// Form fields go too: they hold what the reader typed, and hidden ones hold the site's session keys.
const DROP = 'script, style, svg, noscript, iframe, template, link[rel~=stylesheet], input, textarea, select, option';
// A text box that is not a form field: a comment box, or a block of an editable page (a wiki, Notion). Not every
// contenteditable: some sites show their article in one.
const BOXES = '[contenteditable]:not([contenteditable=false])[role=textbox]';
// Anything but whitespace and the invisible characters an editor keeps in an empty box.
const TEXT = /[^\s\u200B\u2060]/;
// A meta tag with one of these in its name is a key of the reader's session, not about the page.
const SECRET_NAME = /csrf|xsrf|token|nonce|session/i;
const META_NAMES = ['name', 'property', 'itemprop', 'http-equiv', 'id'];
// The data-* attributes the reader (Defuddle) looks at: lazy images, code languages, formulas, footnotes, callouts, and
// the markers it knows a site's blocks by. Every other one goes: sites keep ids, state and tokens there.
const KEEP_DATA = new Set((
	'ad-wrapper as author block callout callout-fold callout-title caps component component-name container counter cy date ' +
	'definition display entry fn footnote-id icon katex lang language latex lazy-src lazy-srcset line line-number link-name math ' +
	'mathml message-author-role mjx-texclass nimg offset-key optimizely orientation original pagelet permalink pressable-container ' +
	'print-layout qa snippet-clipboard-copy-content src srcset sticky subreddit tag-name test test-id testid tex time timestamp ' +
	'topic-id track-load type verso-code word-wrap wrapper-timeline-id xml-rid'
).split(' '));

/** Whether an attribute stays. Out: code (onclick), data-* the reader has no use for, field values, inline images. */
function keepsAttribute(tag: string, name: string, value: string): boolean {
	const n = name.toLowerCase();
	if (n.startsWith('on') || n === 'nonce') return false;
	if (n.startsWith('data-')) return KEEP_DATA.has(n.slice(5));
	if (n === 'value') return tag.toLowerCase() === 'li';
	return !((n === 'src' || n === 'srcset') && /^\s*data:/i.test(value));
}
// What the clipper itself puts on a page: its panel, the highlighter menu and overlays.
const OWN = '#obsidian-clipper-container, .obsidian-highlighter-menu, .obsidian-highlight-overlay, .obsidian-selection-action';

/** Takes the empty text boxes out. False when one holds text: a draft, which is private, or the article itself, and then
 * the menu left around it would pass for the article. No page goes out then; the text of the save stays as it is. */
function dropBoxes(clone: Element): boolean {
	const boxes = Array.from(clone.querySelectorAll(BOXES));
	if (boxes.some((box) => TEXT.test(box.textContent ?? ''))) return false;
	boxes.forEach((box) => box.remove());
	return true;
}

/** The page's HTML without scripts, styles, svg, frames, inline data: images, form fields, comments, session keys in meta
 * tags and code or private data in attributes. Links stay as they are, with what their address holds. '' when it is over the cap, when
 * a text box on it holds text (a draft, or the article of an editable page), and in Reader mode, where the document is the clipper's own page and no longer the site's. Works on a clone, so the page on
 * screen does not change. */
export function cleanPageHtml(doc: Document): string {
	const root = doc.documentElement;
	if (!root || root.classList.contains('obsidian-reader-active')) return '';
	const clone = root.cloneNode(true) as Element;
	clone.querySelectorAll(`${DROP}, ${OWN}`).forEach((el) => el.remove());
	if (!dropBoxes(clone)) return '';
	clone.querySelectorAll('meta').forEach((el) => {
		if (META_NAMES.some((a) => SECRET_NAME.test(el.getAttribute(a) ?? ''))) el.remove();
	});
	for (const el of [clone, ...Array.from(clone.querySelectorAll('*'))]) {
		for (const a of Array.from(el.attributes)) if (!keepsAttribute(el.tagName, a.name, a.value)) el.removeAttribute(a.name);
	}
	const walker = doc.createTreeWalker(clone, 128 /* NodeFilter.SHOW_COMMENT */);
	const comments: Node[] = [];
	while (walker.nextNode()) comments.push(walker.currentNode);
	comments.forEach((c) => c.parentNode?.removeChild(c));
	const html = clone.outerHTML || '';
	return html.length <= MAX_PAGE_HTML_CHARS ? html : '';
}

// One attribute in a tag: a space, its name, and a value in quotes or bare.
const ATTRIBUTE = /\s+([^\s=>"'/]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>"']+))?/g;

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A page around the HTML of one post (Substack's API answers the post body alone). The background worker has no DOM,
 * so the same tags are taken out by their names. '' for an empty post or one over the cap. */
export function postPageHtml(title: string, bodyHtml: string): string {
	const body = bodyHtml
		.replace(/<!--[\s\S]*?-->/g, '')
		.replace(/<(script|style|svg|noscript|iframe|template|textarea|select)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
		.replace(/<([a-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/gi, (_all, tag: string, attrs: string) =>
			/^input$/i.test(tag) ? '' : `<${tag}${attrs.replace(ATTRIBUTE, (a, name: string, value = '') => (keepsAttribute(tag, name, value.replace(/^["']/, '')) ? a : ''))}>`)
		.trim();
	if (!body) return '';
	const t = escapeHtml(title);
	const html = `<!doctype html><html><head><title>${t}</title></head><body><article><h1>${t}</h1>${body}</article></body></html>`;
	return html.length <= MAX_PAGE_HTML_CHARS ? html : '';
}
