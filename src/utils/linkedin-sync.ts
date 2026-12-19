// READ-581: bring the signed-in user's LinkedIn saved posts into LazyReader, with
// the post text sent along with the link. Built on the shared list runner
// (sync-list.ts). The session cookies stay in the browser; the JSESSIONID value
// goes only to linkedin.com, in the csrf-token header, and is never stored.
//
// PROBED LIVE 2026-12-10 (signed-in Chrome, structure only):
//   GET https://www.linkedin.com/voyager/api/graphql?variables=(start:0,count:50,query:(flagshipSearchIntent:SEARCH_MY_ITEMS_SAVED_POSTS))&queryId=<LINKEDIN_QUERY_ID>
//     header csrf-token (JSESSIONID without quotes), credentials include -> 200 JSON
//     -> data.searchDashClustersByAll = { paging: { start, count, total }, metadata: { paginationToken },
//          elements: [ { items: [ { item: { entityResult } } ] } ] }
//     entityResult: trackingUrn, title.text (author), primarySubtitle.text (headline),
//          summary.text (the whole post text, 2,000+ characters seen).
//     The variables value is LinkedIn's tuple syntax and stays unencoded.
// ASSUMED (from a competitor's approach notes, not probed live):
//   Later pages: variables (start:<n>,count:<c>,query:(...),paginationToken:<token>).
//   The last page has no items, or start + items >= paging.total, or no token.
//   Other kinds of urn (ugcPost, share) open at /feed/update/<urn>/ too.
//   READ-632: entityResult.entityEmbeddedObject.image.attributes[].detailData.vectorImage
//     { rootUrl, artifacts[] { width, fileIdentifyingUrlPathSegment } } holds the post's picture.
//   A 400, 404 or 5xx, or a 200 without the data, means the queryId rotated.
import { checkListStatus, runListSync, SyncStop, titleFrom, type ListPage, type ListRunKind, type ListSource } from './sync-list';
import type { SyncDeps, SyncPost } from './sync-core';

export const LINKEDIN_ORIGIN = 'https://www.linkedin.com';
export const LINKEDIN_GRAPHQL_URL = `${LINKEDIN_ORIGIN}/voyager/api/graphql`;
// Rotates when LinkedIn deploys. Read from LinkedIn's own saved-posts page on 2026-12-10.
// When it goes stale the sync stops with "LinkedIn changed how saved posts are read".
export const LINKEDIN_QUERY_ID = 'voyagerSearchDashClusters.e438ab99259203e9c1cd3f358e217282';
export const LINKEDIN_PAGE_SIZE = 50;
// LinkedIn is strict about automation: slower than the shared default.
export const LINKEDIN_PAGE_DELAY_MS = 4000;
export const LINKEDIN_TITLE_MAX = 120;
export const LINKEDIN_CHANGED_MESSAGE = 'LinkedIn changed how saved posts are read. The clipper needs an update.';
const SIGNED_OUT_MESSAGE = 'Sign in to LinkedIn in this browser';

/** The list URL. Tuple syntax: parentheses, colons and commas stay literal. */
export function savedUrl(start: number, count: number, token: string | null): string {
	const tok = token ? `,paginationToken:${encodeURIComponent(token)}` : '';
	const variables = `(start:${start},count:${count},query:(flagshipSearchIntent:SEARCH_MY_ITEMS_SAVED_POSTS)${tok})`;
	return `${LINKEDIN_GRAPHQL_URL}?variables=${variables}&queryId=${LINKEDIN_QUERY_ID}`;
}

/** Our cursor is "<start>|<token>". Anything unreadable starts at the top. */
export function parseCursor(cursor: string | null): { start: number; token: string | null } {
	if (!cursor) return { start: 0, token: null };
	const at = cursor.indexOf('|');
	if (at < 0) return { start: 0, token: null };
	const start = Number(cursor.slice(0, at));
	const token = cursor.slice(at + 1);
	if (!Number.isInteger(start) || start < 0 || !token) return { start: 0, token: null };
	return { start, token };
}

const text = (v: any): string => (typeof v?.text === 'string' ? v.text.trim() : '');

function picturesOf(e: any): string[] {
	const attributes = e?.entityEmbeddedObject?.image?.attributes;
	return (Array.isArray(attributes) ? attributes : []).flatMap((a: any) => {
		const v = a?.detailData?.vectorImage;
		const widest = [...(Array.isArray(v?.artifacts) ? v.artifacts : [])].sort((x, y) => (y?.width ?? 0) - (x?.width ?? 0))[0];
		return v?.rootUrl && widest?.fileIdentifyingUrlPathSegment ? [`${v.rootUrl}${widest.fileIdentifyingUrlPathSegment}`] : [];
	});
}

/** Pure: one entityResult to a post, or null when its urn is not a post. */
export function parseEntity(e: any): SyncPost | null {
	const urn = typeof e?.trackingUrn === 'string' ? e.trackingUrn : '';
	const m = urn.match(/^urn:li:(activity|ugcPost|share):(\d+)$/);
	if (!m) return null;
	const id = m[1] === 'activity' ? m[2] : urn;
	const author = text(e.title);
	const headline = text(e.primarySubtitle);
	const body = text(e.summary);
	let title = titleFrom(body, `Post by ${author || 'someone'}`, LINKEDIN_TITLE_MAX);
	// "Author: first line" only while it still fits; otherwise the line alone.
	if (body && author) {
		const prefixed = `${author}: ${title}`;
		if (Array.from(prefixed).length <= LINKEDIN_TITLE_MAX) title = prefixed;
	}
	const who = author + (author && headline ? `, ${headline}` : headline);
	const images = picturesOf(e);
	return {
		...(images.length ? { images } : {}),
		id,
		url: `${LINKEDIN_ORIGIN}/feed/update/${urn}/`,
		title,
		siteName: 'LinkedIn',
		text: body ? (who ? `${who}\n\n${body}` : body) : undefined,
	};
}

/** Pure: one saved-posts response to a page. `start` is the offset this page was asked for. */
export function parseSavedPosts(json: any, start = 0, count = LINKEDIN_PAGE_SIZE): ListPage {
	const root = json?.data?.searchDashClustersByAll;
	const clusters = Array.isArray(root?.elements) ? root.elements : [];
	const posts: SyncPost[] = [];
	let items = 0;
	for (const cluster of clusters) {
		for (const it of Array.isArray(cluster?.items) ? cluster.items : []) {
			items++;
			const post = parseEntity(it?.item?.entityResult);
			if (post) posts.push(post);
		}
	}
	const token = typeof root?.metadata?.paginationToken === 'string' ? root.metadata.paginationToken : '';
	const total = Number(root?.paging?.total);
	const last = items === 0 || !token || (Number.isFinite(total) && start + items >= total);
	// The next start counts what came back, not what was asked for: LinkedIn may send fewer than `count`.
	return { posts, next: last ? null : `${start + items}|${token}` };
}

async function csrfToken(deps: SyncDeps): Promise<string> {
	let raw: string | null | undefined = null;
	try { raw = await deps.cookie?.(LINKEDIN_ORIGIN, 'JSESSIONID'); } catch { raw = null; }
	const value = (raw ?? '').trim().replace(/^"+|"+$/g, '');
	if (!value) throw new SyncStop('signed-out', SIGNED_OUT_MESSAGE);
	return value;
}

export function linkedinSource(): ListSource {
	return {
		service: 'linkedin',
		resendPictures: true,
		pageDelayMs: LINKEDIN_PAGE_DELAY_MS,
		async lists(deps) {
			return [{
				key: 'saved',
				async fetchPage(cursor) {
					const csrf = await csrfToken(deps);
					const { start, token } = parseCursor(cursor);
					const res = await deps.fetchFn(savedUrl(start, LINKEDIN_PAGE_SIZE, token), {
						credentials: 'include',
						headers: { 'csrf-token': csrf, Accept: 'application/json' },
					});
					// A redirect to a login or authwall page means the session is gone.
					if (res.redirected && /\/(login|uas\/|checkpoint|authwall)/.test(String(res.url ?? ''))) throw new SyncStop('signed-out', SIGNED_OUT_MESSAGE);
					// 999 is LinkedIn's own "automated traffic" answer.
					if (res.status === 999) throw new SyncStop('rate-limited', 'LinkedIn asked us to slow down. Try again later.');
					if (res.status === 400 || res.status === 404 || res.status >= 500) throw new SyncStop('error', LINKEDIN_CHANGED_MESSAGE);
					checkListStatus(res.status, 'LinkedIn');
					let json: any;
					try { json = await res.json(); } catch { throw new SyncStop('signed-out', SIGNED_OUT_MESSAGE); }
					if (!json?.data?.searchDashClustersByAll) throw new SyncStop('error', LINKEDIN_CHANGED_MESSAGE);
					return parseSavedPosts(json, start);
				},
			}];
		},
	};
}

export const runLinkedinSync = (deps: SyncDeps, kind: ListRunKind) => runListSync(deps, linkedinSource(), kind);
