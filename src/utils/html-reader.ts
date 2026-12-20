// How the background turns HTML into text. Two files answer, with the same exports:
// this one asks the offscreen document, because a service worker has no DOM;
// html-reader.firefox.ts does it in place. webpack.config.js swaps them for the
// Firefox builds, so Defuddle never enters the service worker of the others.
import { ensureOffscreen, releaseOffscreen } from './offscreen-doc';
import type { PageText } from './waiting-finisher';
import { withTimeout } from './with-timeout';

// The offscreen document is shared (offscreen-doc.ts): taken on first use in a run,
// let go when the run ends; it closes only when nobody else uses it.
const OFFSCREEN_HOLDER = 'finish';
const EXTRACT_CAP_MS = 20_000;

async function askOffscreen(message: { action: 'extractHtml' | 'contentToMarkdown'; html: string; url: string }): Promise<PageText> {
	await ensureOffscreen(OFFSCREEN_HOLDER);
	const res: any = await withTimeout((chrome as any).runtime.sendMessage({ target: 'offscreen', ...message }), EXTRACT_CAP_MS, 'Offscreen extraction');
	if (!res?.ok) throw new Error(res?.error || 'Offscreen extraction failed');
	return { text: String(res.text || ''), title: String(res.title || ''), pageHtml: String(res.pageHtml || '') };
}

/** A whole fetched page to its article text. */
export const extractHtml = (html: string, url: string): Promise<PageText> => askOffscreen({ action: 'extractHtml', html, url });

/** The article HTML a content script returned, to markdown. */
export const contentToMarkdown = async (html: string, url: string): Promise<string> =>
	(await askOffscreen({ action: 'contentToMarkdown', html, url })).text;

/** The run is over: whatever was held open for reading can go. */
export const releaseHtmlReader = (): Promise<void> => releaseOffscreen(OFFSCREEN_HOLDER);
