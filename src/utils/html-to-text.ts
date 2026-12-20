// Fetched HTML to article text, with Defuddle and the markdown converter running
// exactly as they do in a page (content.ts). Needs a DOM: the offscreen document
// (Chrome, Edge) or the background page (Firefox). Never import it from code that
// ends up in a service worker; html-reader.ts is the way in from the background.
import Defuddle, { createMarkdownContent } from 'defuddle/full';
import { cleanPageHtml } from './page-html';
import { defuddleOptions } from './store-build';

/** A whole page: its article as markdown, its title, and the cleaned HTML kept beside the text. */
export function htmlToArticle(html: string, url: string): { title: string; text: string; pageHtml: string } {
	const doc = new DOMParser().parseFromString(html, 'text/html');
	// Before Defuddle and the base below change the document.
	const pageHtml = cleanPageHtml(doc);
	// Relative links need a base; the parsed document has none.
	if (!doc.querySelector('base')) {
		const base = doc.createElement('base');
		base.href = url;
		doc.head.prepend(base);
	}
	// The same options as a clip from the page, so a post comes without its comments.
	const defuddled = new Defuddle(doc, defuddleOptions(url)).parse();
	return { title: defuddled.title || '', text: createMarkdownContent(defuddled.content, url), pageHtml };
}

/** Article HTML that was already taken out of its page, as markdown. */
export const articleHtmlToMarkdown = (html: string, url: string): string => createMarkdownContent(html, url);
