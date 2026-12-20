// READ-181: the two LazyReader calls the finisher makes. Kept in one small
// file so the shapes are easy to adjust (the server side is built in parallel).
//   POST {base}/listWaiting  x-reader-token, { codes: ['needs_text', 'needs_transcript', 'needs_feed'], manual?: true, skip?: [id] } -> { items: [{ id, url, title, created_at, code }] }
//        code is 'needs_text' (an article) 'needs_transcript' (a YouTube video, READ-38) or
//        'needs_feed' (READ-414, a followed site's feed the server cannot open);
//        a server that predates it sends no code, read as 'needs_text'.
//   POST {base}/provideText  x-reader-token, { item_id, text, title?, publisher?, html?, html_cleaned? } | { item_id, outcome: 'unreadable' }
//        title (READ-249) is sent only when the clipper read a real one from the page; the
//        server keeps an existing real title and uses this one only when the item has none.
//        READ-357: YouTube transcripts send the video's title and, as publisher, the channel;
//        the server uses them only when the stored title is empty or a link.
//        -> { ok: true, outcome?: 'members_only' }
//   POST {base}/provideFeedText  x-reader-token, { feed_id, text }   (READ-414)
//        the raw feed (or the page that links it) of a site that turns the server away; code 'needs_feed'
//        rows are listed only because the request asks for that code.
//        -> { feed, added } | { needs_device: "<url>" } (read this link next) | { feed, already: true }
// {base} comes from the capture URL setting: ".../api/capture" -> ".../api".

import { isTransientSend } from './sync-core';

export type WaitingCode = 'needs_text' | 'needs_transcript' | 'needs_feed';

export const ALL_CODES: readonly WaitingCode[] = ['needs_text', 'needs_transcript', 'needs_feed'];

// The server names this many saves at most, the oldest first (feeds come on top of them),
// and looks at this many ids of `skip`.
export const LIST_PAGE = 20;
export const SKIP_LIMIT = 100;

export interface WaitingItem {
	id: string;
	url: string;
	title: string;
	created_at?: string;
	code: WaitingCode;
}

export interface ListRequest {
	// What to ask for. Without it, everything.
	codes?: readonly WaitingCode[];
	// Someone pressed a button. The server tells people whether a browser finishes
	// their waiting saves by itself, and a press says nothing about that.
	manual?: boolean;
	// Saves to leave out of the answer. One that is missing from it may still wait.
	skip?: readonly string[];
}

export interface ListResult {
	ok: boolean;
	status?: number;
	items: WaitingItem[];
	error?: string;
}

export interface ProvideResult {
	ok: boolean;
	status?: number;
	outcome?: 'members_only' | string;
	error?: string;
	// READ-414: provideFeedText answered with a link to read next.
	needsDevice?: string;
}

export interface WaitingApi {
	list(ask?: ListRequest): Promise<ListResult>;
	// READ-600: html is the page the text was read from (page-html.ts), kept by the server as the save's original.
	provideText(itemId: string, text: string, title?: string, publisher?: string, html?: string): Promise<ProvideResult>;
	markUnreadable(itemId: string): Promise<ProvideResult>;
	provideFeedText(feedId: string, text: string): Promise<ProvideResult>;
}

/** Endpoint URL for a function name, derived from the capture URL, or null. */
export function endpointUrl(captureUrl: string, name: 'listWaiting' | 'provideText' | 'provideFeedText' | 'registerClipper' | 'getMyRole' | 'shareTypes' | 'clipperAddToList' | 'clipperUndoAdd'): string | null {
	try {
		const u = new URL(captureUrl);
		if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
		const path = u.pathname.replace(/\/+$/, '');
		u.search = '';
		u.hash = '';
		u.pathname = /\/capture$/.test(path) ? path.replace(/\/capture$/, `/${name}`) : `/api/${name}`;
		return u.toString();
	} catch {
		return null;
	}
}

/** Pure: a listWaiting body to items. Entries without id and url are dropped. */
export function parseWaitingItems(json: any): WaitingItem[] {
	const items = Array.isArray(json?.items) ? json.items : [];
	const out: WaitingItem[] = [];
	for (const it of items) {
		if (!it || typeof it.id !== 'string' || typeof it.url !== 'string' || !it.id || !it.url) continue;
		out.push({
			id: it.id,
			url: it.url,
			title: typeof it.title === 'string' ? it.title : '',
			created_at: typeof it.created_at === 'string' ? it.created_at : undefined,
			code: it.code === 'needs_transcript' || it.code === 'needs_feed' ? it.code : 'needs_text',
		});
	}
	return out;
}

/** What one call came to. No status: no answer. */
interface ServerReply {
	ok: boolean;
	status?: number;
	json?: any;
	error?: string;
}

/** Makes one call to Lazy Reader. Never throws. */
export type AskServer = (name: 'listWaiting' | 'provideText' | 'provideFeedText', body: Record<string, unknown>) => Promise<ServerReply>;

async function post(fetchFn: typeof fetch, url: string, token: string, body: unknown): Promise<ServerReply> {
	try {
		const res = await fetchFn(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'x-reader-token': token },
			body: JSON.stringify(body),
		});
		let json: any;
		try { json = await res.json(); } catch { /* empty or non-JSON body */ }
		return { ok: res.ok, status: res.status, json, error: res.ok ? undefined : json?.error || `Request failed with status ${res.status}` };
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	}
}

/** The calls made from here, with the clipper's own token. Never logs it. */
export function createWaitingApi(captureUrl: string, token: string, fetchFn: typeof fetch = fetch): WaitingApi {
	return waitingApi(async (name, body) => {
		const url = endpointUrl(captureUrl, name);
		if (!token || !url) return { ok: false, status: 401, error: 'Missing capture URL or token' };
		return post(fetchFn, url, token, body);
	});
}

/** What is sent and how an answer is read, whoever makes the call. */
export function waitingApi(ask: AskServer): WaitingApi {
	return {
		async list({ codes = ALL_CODES, manual = false, skip = [] } = {}) {
			const r = await ask('listWaiting', { codes, ...(manual ? { manual: true } : {}), ...(skip.length ? { skip } : {}) });
			return { ok: r.ok, status: r.status, items: r.ok ? parseWaitingItems(r.json) : [], error: r.error };
		},
		async provideText(itemId, text, title, publisher, html) {
			const t = (title ?? '').trim();
			const p = (publisher ?? '').trim();
			const body = { item_id: itemId, text, ...(t ? { title: t } : {}), ...(p ? { publisher: p } : {}) };
			let r = await ask('provideText', html ? { ...body, html, html_cleaned: 1 } : body);
			// READ-600: the text matters more than the page: once more without the HTML.
			if (html && isTransientSend(r)) r = await ask('provideText', body);
			return { ok: r.ok, status: r.status, outcome: r.json?.outcome, error: r.error };
		},
		async markUnreadable(itemId) {
			const r = await ask('provideText', { item_id: itemId, outcome: 'unreadable' });
			return { ok: r.ok, status: r.status, outcome: r.json?.outcome, error: r.error };
		},
		async provideFeedText(feedId, text) {
			const r = await ask('provideFeedText', { feed_id: feedId, text });
			const next = r.ok && typeof r.json?.needs_device === 'string' && r.json.needs_device ? r.json.needs_device : undefined;
			// READ-414: a 200 that carries `error` means the posts did not save; not a read.
			const saveError = r.ok && typeof r.json?.error === 'string' && r.json.error ? r.json.error : undefined;
			return { ok: r.ok && !saveError, status: r.status, needsDevice: next, error: r.error ?? saveError };
		},
	};
}
