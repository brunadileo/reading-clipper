// The offscreen document of Chrome and Edge. The service worker has no DOM, so it
// sends fetched HTML here (html-reader.ts) and gets the article text back. No
// window, no tab, nothing on screen.
import { articleHtmlToMarkdown, htmlToArticle } from './utils/html-to-text';

type Msg =
	| { target: 'offscreen'; action: 'extractHtml'; html: string; url: string }
	| { target: 'offscreen'; action: 'contentToMarkdown'; html: string; url: string };

chrome.runtime.onMessage.addListener((request: Msg, _sender, sendResponse) => {
	if (!request || request.target !== 'offscreen') return undefined;
	try {
		if (request.action === 'extractHtml') {
			sendResponse({ ok: true, ...htmlToArticle(request.html, request.url) });
		} else if (request.action === 'contentToMarkdown') {
			sendResponse({ ok: true, text: articleHtmlToMarkdown(request.html, request.url) });
		} else {
			sendResponse({ ok: false, error: 'Unknown action' });
		}
	} catch (e) {
		sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
	}
	return false;
});
