// Builds the JSON body for Reading's `capture` function and asks the
// background worker to POST it. The endpoint sends no CORS headers, so the
// request has to run from the background worker (see background.ts), not
// from this popup/content-script context.
import browser from './browser-polyfill';
import { MAX_PAGE_HTML_CHARS } from './page-html';
import type { PageHighlight } from './page-highlights';
import { isTransientSend } from './sync-core';

export interface ReadingCaptureBody {
	url: string;
	title: string;
	site_name: string;
	text?: string;
	// READ-37/39/38/36: where an automatic save came from. The server keeps only
	// 'substack', 'instagram', 'youtube' and 'medium'.
	source?: ReadingSource;
	// READ-200: the channel, shown on the item page. The server keeps only the
	// four values it allows a token client to name and stores 'token' otherwise.
	via?: ReadingVia;
	// READ-399: the reader's own note. Left out when empty. The server keeps up
	// to 10,000 characters and appends it under an older note on a re-save.
	note?: string;
	// READ-581: folder or collection names of a synced save (an X bookmark folder,
	// an Instagram or TikTok collection). The server keeps at most 5.
	tags?: string[];
	// READ-632: the pictures of a synced post. The server reads them like Instagram slides.
	images?: string[];
	resend?: boolean;
	// READ-600: the page's cleaned HTML (page-html.ts). The server keeps it as the save's original. Left out when
	// empty or over the cap.
	html?: string;
	// Always beside html: says page-html.ts cleaned it. The server keeps no page without it.
	html_cleaned?: 1;
	// READ-600: true when the reader cut or edited the text, which the server then keeps as it is.
	text_part?: true;
	// READ-633: what was marked on the page. The server stores each as a highlight of the item.
	highlights?: PageHighlight[];
}

// READ-581 adds the five social networks.
export type ReadingSource = 'substack' | 'instagram' | 'youtube' | 'medium' | 'reddit' | 'x' | 'threads' | 'linkedin' | 'tiktok';

export type ReadingVia =
	| 'chrome-clipper' | 'substack-saved' | 'instagram-saved' | 'medium-saved'
	| 'reddit-saved' | 'x-saved' | 'threads-saved' | 'linkedin-saved' | 'tiktok-saved';

export const MAX_READING_TAGS = 5;

export interface BuildReadingCaptureBodyParams {
	url: string;
	title: string;
	siteName: string;
	text: string;
	source?: ReadingSource;
	via?: ReadingVia;
	note?: string;
	tags?: string[];
	images?: string[];
	resend?: boolean;
	html?: string;
	textPart?: boolean;
	highlights?: PageHighlight[];
}

export const MAX_READING_NOTE_CHARS = 10000;

// The new home (READ-18) stores full text as a file and caps it at 96,000
// words. 500,000 bytes stays under that for any language and still fits one
// request; only very long pages are cut. (Base44's 20,000-byte field limit
// is gone since READ-21 pointed the clipper at lazyreader.app.)
export const MAX_READING_TEXT_BYTES = 500000;
export const READING_TEXT_CUT_NOTE =
	'\n\n[Lazy Reader Clipper: this page is very long, so only the first part was saved.]';

const encoder = new TextEncoder();
const byteLength = (s: string) => encoder.encode(s).length;

/**
 * Cut text to fit MAX_READING_TEXT_BYTES (UTF-8), note included. Cuts on
 * whole characters and, when one is near, at the end of a paragraph.
 */
export function fitReadingText(text: string): string {
	if (byteLength(text) <= MAX_READING_TEXT_BYTES) return text;

	const budget = MAX_READING_TEXT_BYTES - byteLength(READING_TEXT_CUT_NOTE);
	const chars = Array.from(text);
	let lo = 0;
	let hi = chars.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (byteLength(chars.slice(0, mid).join('')) <= budget) lo = mid;
		else hi = mid - 1;
	}

	let cut = chars.slice(0, lo).join('');
	// Paragraph breaks can carry spaces ("  \n  \n" from <br> line ends).
	const lastBreak = Array.from(cut.matchAll(/\n[ \t]*\n/g)).pop();
	if (lastBreak?.index !== undefined && lastBreak.index > cut.length * 0.8) {
		cut = cut.slice(0, lastBreak.index);
	}
	return cut.trimEnd() + READING_TEXT_CUT_NOTE;
}

/**
 * Build the JSON body Reading's `capture` function expects. Pure function,
 * no browser APIs, so it is unit-testable on its own.
 */
export function buildReadingCaptureBody(params: BuildReadingCaptureBodyParams): ReadingCaptureBody {
	const body: ReadingCaptureBody = {
		url: params.url,
		title: params.title,
		site_name: params.siteName,
	};

	if (params.source) body.source = params.source;
	if (params.via) body.via = params.via;

	// Empty names are dropped and the field is left out when nothing remains.
	const tags = [...new Set((params.tags ?? []).map((t) => String(t ?? '').trim()).filter(Boolean))].slice(0, MAX_READING_TAGS);
	if (tags.length) body.tags = tags;

	if (params.images?.length) body.images = params.images;
	if (params.resend) body.resend = true;

	// Only a non-empty string goes out; the box is capped at 10,000 characters
	// and the server cuts there too. Line breaks are kept as typed.
	if (typeof params.note === 'string' && params.note.trim().length > 0) {
		body.note = Array.from(params.note).slice(0, MAX_READING_NOTE_CHARS).join('');
	}

	// The caller passes the note body, which never holds frontmatter, so the
	// text is sent as-is. An article that opens with a "---" rule stays whole.
	const text = (params.text || '').trim();
	// Empty text is left out entirely, so Reading falls back to fetching the
	// page itself instead of storing an empty article.
	if (text.length > 0) {
		body.text = fitReadingText(text);
		if (params.textPart) body.text_part = true;
	}
	if (params.html && params.html.length <= MAX_PAGE_HTML_CHARS) {
		body.html = params.html;
		body.html_cleaned = 1;
	}
	if (params.highlights?.length) body.highlights = params.highlights;

	return body;
}

export interface ReadingSendResult {
	ok: boolean;
	status?: number;
	data?: { id?: string; status?: string; created?: string; readUrl?: string; error?: string };
	error?: string;
}

/**
 * The save's request. Runs in the background worker only (the endpoint sends no
 * CORS headers). READ-600: a save that fails with the page HTML goes once more
 * without it, because the save matters more than its original. Safe to repeat:
 * capture dedupes by URL.
 */
export async function postCapture(
	body: ReadingCaptureBody,
	captureUrl: string,
	token: string,
	fetchFn: typeof fetch = fetch
): Promise<ReadingSendResult> {
	const result = await postOnce(body, captureUrl, token, fetchFn);
	if (!body.html || !isTransientSend(result)) return result;
	const { html: _html, html_cleaned: _cleaned, ...rest } = body;
	return postOnce(rest, captureUrl, token, fetchFn);
}

/** The POST itself. Never logs the token. */
async function postOnce(
	body: ReadingCaptureBody,
	captureUrl: string,
	token: string,
	fetchFn: typeof fetch
): Promise<ReadingSendResult> {
	if (!captureUrl || !token) return { ok: false, status: 401, error: 'Missing capture URL or token' };
	try {
		const response = await fetchFn(captureUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'x-reader-token': token },
			body: JSON.stringify(body),
		});
		let data: ReadingSendResult['data'];
		try {
			data = await response.json();
		} catch {
			// Non-JSON or empty body; leave data undefined.
		}
		return {
			ok: response.ok,
			status: response.status,
			data,
			error: response.ok ? undefined : data?.error || `Request failed with status ${response.status}`,
		};
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * The background's save path (READ-233): one POST with the stored token. A
 * missing or rejected token comes back as 'not-connected' with no retry and no
 * lookup; the popup and Settings offer "Sign in with LazyReader".
 */
export async function captureWithToken(
	body: ReadingCaptureBody,
	captureUrl: string,
	token: string | undefined,
	fetchFn: typeof fetch = fetch
): Promise<ReadingSendResult> {
	const result = token ? await postCapture(body, captureUrl, token, fetchFn) : ({ ok: false, status: 401 } as ReadingSendResult);
	return result.status === 401 ? { ok: false, status: 401, error: 'not-connected' } : result;
}

/**
 * Ask the background worker to POST the body to Reading's capture URL.
 * Never logs the token; only the background worker sees it, in the request
 * header it sends.
 */
export async function sendToReading(
	body: ReadingCaptureBody,
	captureUrl: string,
	token: string
): Promise<ReadingSendResult> {
	try {
		const response = await browser.runtime.sendMessage({
			action: 'sendToReading',
			captureUrl,
			token,
			body,
		});
		return response as ReadingSendResult;
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
