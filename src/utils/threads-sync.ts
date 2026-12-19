// READ-581: bring the user's Threads saved posts into LazyReader from inside
// their own signed-in browser. One newest-first list, run by the shared list
// runner (sync-list.ts). The login cookie stays in the browser and is never
// read; each post goes to LazyReader with its text.
//
// PROBED LIVE 2026-12-10 (signed-in Chrome, structure only):
//   GET https://www.threads.com/saved (credentials include) -> HTML. One
//     <script type="application/json"> holds "saved_media":
//     { edges: [{ node: { thread_items: [{ post, parent_post_unavailable_reason }], thread_type, id } }],
//       page_info: { end_cursor, has_next_page } }
//     post: pk, id, code, permalink, user { username }, caption { text } | null, taken_at,
//     media_type, text_post_app_info { is_reply, share_info, link_preview_attachment? }
// ASSUMED for READ-632 (Instagram's media shape, which Threads shares; not probed):
//     post.image_versions2.candidates[] { url } widest first, post.carousel_media[] (the same per slide),
//     post.video_versions[] on a video.
//   The HTML also holds "DTSGInitialData",[],{"token":"<fb_dtsg>"} and "LSD",[],{"token":"<lsd>"}.
// PROBED LIVE 2026-12-10 (older saves, what the Saved page itself sends on scroll):
//   POST https://www.threads.com/api/graphql (NOT /graphql/query: that answers 403 with an HTML page),
//     form body fb_dtsg, lsd, doc_id, fb_api_req_friendly_name, variables
//     { after: <end_cursor>, first: <n>, 64 "__relay_internal__pv__<Name>relayprovider" booleans };
//     headers X-IG-App-ID, X-FB-LSD, X-FB-Friendly-Name
//     -> { data: { xdt_text_app_viewer: { saved_media } }, extensions } (same shape as above, 10 edges a page)
//   Every flag is required (one left out: 200 with errors "missing_required_variable_value"),
//   but any boolean is accepted: all false except IsLoggedIn returns full posts.
//   The doc_id rotates. The page's own scripts (<script src> on static.cdninstagram.com) hold it:
//     __d("BarcelonaSavedPageRefetchableQuery_threadsRelayOperation",[],(function(..){a.exports="<doc_id>"}),null);
//   and the flag names, in the module __d("BarcelonaSavedPageRefetchableQuery.threads.graphql", ...).
// ASSUMED (not seen in a probe):
//   text_post_app_info.share_info.quoted_post (same post shape)
//   text_post_app_info.link_preview_attachment.url
import { SyncStop, checkListStatus, runListSync, titleFrom, type ListPage, type ListRunKind, type ListSource } from './sync-list';
import type { SyncDeps, SyncPost } from './sync-core';

export const THREADS = {
	site: 'https://www.threads.com',
	savedUrl: 'https://www.threads.com/saved',
	queryUrl: 'https://www.threads.com/api/graphql',
	appId: '238260118697367',
	// The paging query. Its id rotates, so each run reads it from the page's own scripts.
	refetchName: 'BarcelonaSavedPageRefetchableQuery',
	scriptHost: 'static.cdninstagram.com',
	pageSize: 25,
	listKey: 'saved',
	siteName: 'Threads',
	// Depth cap for the saved_media search in a parsed script.
	findDepth: 24,
};

export const SIGNED_OUT_MESSAGE = 'Sign in to Threads in this browser';
export const PAGING_MESSAGE = 'Threads changed how older saves are read. Your newest saves were still brought in.';

/** The paging failure with its cause in brackets, so the settings row says what went wrong. */
const pagingStop = (detail: string) => new SyncStop('error', `${PAGING_MESSAGE} (${detail})`);

/** Pure: the start of an answer for the status line. Long unbroken runs (anything token-like) are cut out. */
export function bodyHead(text: string, max = 120): string {
	return String(text ?? '').replace(/\s+/g, ' ').replace(/[A-Za-z0-9_\-:%+/=]{24,}/g, '[...]').replace(/"/g, "'").trim().slice(0, max);
}

export interface ThreadsQuery {
	docId: string;
	// Names of the relay flags the query requires.
	flags: string[];
}

/** Pure: the page's own script URLs on Threads' static host, in page order. */
export function parseScriptUrls(html: string): string[] {
	const out: string[] = [];
	for (const m of html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)) {
		const raw = m[1].replace(/&amp;/g, '&');
		try {
			const u = new URL(raw, THREADS.site);
			if (u.protocol === 'https:' && u.host === THREADS.scriptHost && !out.includes(u.href)) out.push(u.href);
		} catch { /* not a URL: skip */ }
	}
	return out;
}

/** Pure: the paging query's id and flag names from one script, null when this script does not hold it. */
export function parseQuery(js: string): ThreadsQuery | null {
	const id = js.match(new RegExp(`"${THREADS.refetchName}_threadsRelayOperation"[\\s\\S]{0,300}?exports\\s*=\\s*"(\\d+)"`))?.[1];
	if (!id) return null;
	const start = js.indexOf(`__d("${THREADS.refetchName}.threads.graphql"`);
	const flags: string[] = [];
	if (start >= 0) {
		const end = js.indexOf('__d("', start + 5);
		const mod = js.slice(start, end > start ? end : undefined);
		for (const m of mod.matchAll(/__relay_internal__pv__\w+?relayprovider/g)) if (!flags.includes(m[0])) flags.push(m[0]);
	}
	return { docId: id, flags };
}

/** Pure: the variables of one paging call. Every flag must be there; only "logged in" is true. */
export function pagingVariables(cursor: string, flags: string[]): Record<string, unknown> {
	const vars: Record<string, unknown> = { after: cursor, first: THREADS.pageSize };
	for (const f of flags) vars[f] = /BarcelonaIsLoggedInrelayprovider$/.test(f);
	return vars;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Pure: the first object under a `saved_media` key anywhere in a parsed tree, depth limited. */
export function findKey(node: any, key: string, depth = THREADS.findDepth): any | null {
	if (!node || typeof node !== 'object' || depth < 0) return null;
	if (!Array.isArray(node) && node[key] && typeof node[key] === 'object') return node[key];
	for (const child of Array.isArray(node) ? node : Object.values(node)) {
		const hit = findKey(child, key, depth - 1);
		if (hit) return hit;
	}
	return null;
}

/** Pure: the saved_media object from the /saved HTML, null for a login page or a changed page. */
export function findSavedMedia(html: string): any | null {
	const re = /<script\b[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/gi;
	let m: RegExpExecArray | null;
	while ((m = re.exec(html))) {
		if (!m[1].includes('saved_media')) continue;
		try {
			const hit = findKey(JSON.parse(m[1]), 'saved_media');
			if (hit) return hit;
		} catch { /* a script that is not JSON: try the next one */ }
	}
	return null;
}

/** Pure: the fb_dtsg and lsd tokens from the page HTML. */
export function parseTokens(html: string): { dtsg: string | null; lsd: string | null } {
	const grab = (name: string) => html.match(new RegExp(`"${name}",\\s*\\[\\s*\\]\\s*,\\s*\\{\\s*"token"\\s*:\\s*"([^"]+)"`))?.[1] ?? null;
	return { dtsg: grab('DTSGInitialData'), lsd: grab('LSD') };
}

const captionOf = (post: any): string => str(post?.caption?.text).trim();
const nameOf = (post: any): string => str(post?.user?.username).trim();

function postUrl(post: any): string {
	const user = nameOf(post);
	const code = str(post?.code).trim();
	if (user && code) return `${THREADS.site}/@${user}/post/${code}`;
	return str(post?.permalink).trim();
}

// The pictures of one post: the slides of a carousel, else its one image. A video's poster is not a picture.
function picturesOf(post: any): string[] {
	const slides: any[] = Array.isArray(post?.carousel_media) && post.carousel_media.length ? post.carousel_media : [post];
	return slides
		.filter((s) => !s?.video_versions?.length)
		.map((s) => str(s?.image_versions2?.candidates?.[0]?.url))
		.filter(Boolean);
}

/** Pure: one edge (a saved thread) to a post, null when it has no pk or no code. */
function parseEdge(edge: any): SyncPost | null {
	const items: any[] = Array.isArray(edge?.node?.thread_items) ? edge.node.thread_items : [];
	const posts = items.map((i) => i?.post).filter((p) => p && typeof p === 'object');
	const main = posts[0];
	const id = str(main?.pk).trim();
	if (!id || !str(main?.code).trim()) return null;
	const url = postUrl(main);
	if (!url) return null;
	const user = nameOf(main);
	// The author's own only: another user's post in the thread is not the post.
	const own = posts.filter((p) => nameOf(p) === user);
	const multi = own.length > 1;
	const joined = own
		.map((p) => {
			const c = captionOf(p);
			return c && multi && user ? `@${user}: ${c}` : c;
		})
		.filter(Boolean)
		.join('\n\n');
	let text = user ? `@${user}` : '';
	if (joined) text += (text ? '\n\n' : '') + joined;
	const info = main.text_post_app_info;
	const quoted = info?.share_info?.quoted_post;
	const quotedText = captionOf(quoted);
	if (quotedText) {
		const quote = quotedText.split('\n').map((l) => `> ${l}`);
		const who = nameOf(quoted);
		if (who) quote[0] = `> @${who}: ${quotedText.split('\n')[0]}`;
		text += `\n\n${quote.join('\n')}`;
	}
	const link = str(info?.link_preview_attachment?.url).trim();
	if (link) text += `\n\nLink: ${link}`;
	const title = titleFrom(captionOf(main), user ? `Thread by @${user}` : 'Threads post');
	const images = own.flatMap(picturesOf);
	return { id, url, title, siteName: THREADS.siteName, text: text.trim(), ...(images.length ? { images } : {}) };
}

/** Pure: a saved_media object to posts and the cursor of the next page. */
export function parseSavedMedia(savedMedia: any): ListPage {
	const edges = Array.isArray(savedMedia?.edges) ? savedMedia.edges : [];
	const posts: SyncPost[] = [];
	for (const edge of edges) {
		const p = parseEdge(edge);
		if (p) posts.push(p);
	}
	const info = savedMedia?.page_info;
	const end = str(info?.end_cursor);
	return { posts, next: info?.has_next_page === true && end ? end : null };
}

const pageInit = (): RequestInit => ({ credentials: 'include', headers: { Accept: 'text/html' } });

export function threadsSource(): ListSource {
	return {
		service: 'threads',
		resendPictures: true,
		async lists(deps) {
			// Kept for the run: the tokens come from the /saved HTML.
			let tokens: { dtsg: string | null; lsd: string | null } | null = null;

			const getSavedHtml = async (): Promise<string> => {
				const res = await deps.fetchFn(THREADS.savedUrl, pageInit());
				checkListStatus(res.status, 'Threads');
				return res.text();
			};

			// Kept for the run: the page HTML and the paging query read from its scripts.
			let pageHtml: string | null = null;
			let query: ThreadsQuery | null = null;

			// Reads the page's scripts one by one until one holds the paging query. No cookies go to the static host.
			const findQuery = async (html: string): Promise<ThreadsQuery> => {
				const urls = parseScriptUrls(html);
				if (!urls.length) throw pagingStop('no scripts on the Saved page');
				let read = 0;
				for (const url of urls) {
					try {
						const res = await deps.fetchFn(url, { credentials: 'omit' });
						if (res.status < 200 || res.status > 299) continue;
						read++;
						const found = parseQuery(await res.text());
						if (found) return found;
					} catch { /* one script that does not load: try the next */ }
				}
				throw pagingStop(`the paging query is in none of the page's scripts, ${read} of ${urls.length} read`);
			};

			const older = async (cursor: string): Promise<ListPage> => {
				if (!pageHtml) pageHtml = await getSavedHtml();
				if (!tokens) tokens = parseTokens(pageHtml);
				if (!tokens.dtsg || !tokens.lsd) throw pagingStop('no page tokens');
				if (!query) query = await findQuery(pageHtml);
				const body = new URLSearchParams({
					fb_dtsg: tokens.dtsg,
					lsd: tokens.lsd,
					doc_id: query.docId,
					fb_api_req_friendly_name: THREADS.refetchName,
					variables: JSON.stringify(pagingVariables(cursor, query.flags)),
				}).toString();
				const init = {
					method: 'POST',
					headers: {
						'Content-Type': 'application/x-www-form-urlencoded',
						'X-IG-App-ID': THREADS.appId,
						'X-FB-LSD': tokens.lsd,
						'X-FB-Friendly-Name': THREADS.refetchName,
					},
					body,
				};
				// Sent from a threads.com page when the browser wiring is there: the same call from
				// the extension's worker comes back 200 with a body that is not data (live, 2026-12-10).
				let status: number;
				let text: string;
				if (deps.pageFetch) {
					try {
						({ status, text } = await deps.pageFetch(THREADS.savedUrl, THREADS.queryUrl, init));
					} catch (e) {
						throw pagingStop(`the request in a Threads tab failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 160));
					}
					if (status === 0) throw pagingStop(`the request in a Threads tab failed: ${bodyHead(text)}`);
				} else {
					const res = await deps.fetchFn(THREADS.queryUrl, { ...init, credentials: 'include' });
					status = res.status;
					text = await res.text();
				}
				// A rate limit is its own answer; any other failure here means the query changed.
				if (status === 429) checkListStatus(status, 'Threads');
				if (status < 200 || status > 299) throw pagingStop(`Threads answered ${status}`);
				let json: any;
				// Meta puts "for (;;);" in front of some answers, its error ones among them.
				try { json = JSON.parse(text.replace(/^\s*for\s*\(;;\);/, '')); } catch { throw pagingStop(`Threads answered ${status} with a page that is not data: "${bodyHead(text)}"`); }
				const media = findKey(json, 'saved_media');
				if (!media) {
					// Threads' own error text only, cut short: it names the cause (a missing variable, an unknown query).
					const first = Array.isArray(json?.errors) ? str(json.errors[0]?.message) : '';
					const meta = json?.error ? `error ${json.error} ${str(json.errorSummary)} ${str(json.errorDescription)}`.trim() : '';
					throw pagingStop(first || meta ? `Threads said: ${(first || meta).slice(0, 120)}` : `the answer has no saved posts in it: "${bodyHead(text)}"`);
				}
				return parseSavedMedia(media);
			};

			return [{
				key: THREADS.listKey,
				async fetchPage(cursor) {
					if (cursor) return older(cursor);
					const html = await getSavedHtml();
					const media = findSavedMedia(html);
					if (!media) throw new SyncStop('signed-out', SIGNED_OUT_MESSAGE);
					pageHtml = html;
					tokens = parseTokens(html);
					return parseSavedMedia(media);
				},
			}];
		},
	};
}

export const runThreadsSync = (deps: SyncDeps, kind: ListRunKind) => runListSync(deps, threadsSource(), kind);
