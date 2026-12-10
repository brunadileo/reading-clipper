// READ-581: bring the user's Reddit saved posts and comments into LazyReader
// from inside their own signed-in browser. One newest-first list, run by the
// shared list runner (sync-list.ts). The login cookie stays in the browser and
// is never read; each post goes to LazyReader with its text.
//
// ASSUMED SHAPES (from Reddit's public listing format, not yet probed live;
// Reddit is blocked in the probe browser, 2026-12-10):
//   GET https://www.reddit.com/api/me.json
//     -> { data: { name } } when signed in, {} when signed out
//   GET https://www.reddit.com/user/<name>/saved.json?limit=100&raw_json=1&after=<c>
//     -> { data: { after, children: [{ kind: 't3' | 't1', data }] } }
//     t3 (post):    name, title, permalink, subreddit, author, is_self, selftext, url
//     t1 (comment): name, permalink, subreddit, author, link_title, body
import { SyncStop, checkListStatus, runListSync, titleFrom, type ListPage, type ListRunKind, type ListSource } from './sync-list';
import type { SyncDeps, SyncPost } from './sync-core';

export const REDDIT = {
	site: 'https://www.reddit.com',
	meUrl: 'https://www.reddit.com/api/me.json',
	savedUrl: (name: string) => `https://www.reddit.com/user/${encodeURIComponent(name)}/saved.json`,
	pageSize: 100,
	listKey: 'saved',
	siteName: 'Reddit',
};

const SIGNED_OUT_MESSAGE = 'Sign in to Reddit in this browser';

/** Pure: the signed-in username from me.json, null when signed out. */
export function parseMe(json: any): string | null {
	const name = json?.data?.name;
	return typeof name === 'string' && name.trim() ? name.trim() : null;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** True for an http(s) link that leaves Reddit's own permalink behind (a link post). */
function externalLink(d: any): string | null {
	if (d?.is_self !== false) return null;
	const url = str(d.url).trim();
	if (!/^https?:\/\//i.test(url)) return null;
	const permalink = str(d.permalink);
	if (permalink && url.endsWith(permalink)) return null;
	return url;
}

function parsePost(d: any, id: string, url: string): SyncPost {
	const sub = str(d.subreddit);
	const author = str(d.author) || '[deleted]';
	const header = sub ? `r/${sub}, posted by u/${author}` : `Posted by u/${author}`;
	const link = externalLink(d);
	const selftext = str(d.selftext).trim();
	let text = header;
	if (link) text += `\nLink: ${link}`;
	if (selftext) text += `\n\n${selftext}`;
	return { id, url, title: titleFrom(str(d.title), 'Reddit post'), siteName: REDDIT.siteName, text };
}

function parseComment(d: any, id: string, url: string): SyncPost {
	const sub = str(d.subreddit);
	const author = str(d.author) || '[deleted]';
	const on = str(d.link_title).trim();
	const title = titleFrom(on ? `Comment by u/${author} on "${on}"` : `Comment by u/${author}`, 'Reddit comment');
	const header = sub ? `r/${sub}, comment by u/${author}` : `Comment by u/${author}`;
	const body = str(d.body).trim();
	return { id, url, title, siteName: REDDIT.siteName, text: body ? `${header}\n\n${body}` : header };
}

/** Pure: one saved.json response to posts and the cursor of the next page. */
export function parseSavedListing(json: any): ListPage {
	const children = Array.isArray(json?.data?.children) ? json.data.children : [];
	const posts: SyncPost[] = [];
	for (const child of children) {
		const d = child?.data;
		const id = str(d?.name);
		const permalink = str(d?.permalink);
		if (!id || !permalink.startsWith('/')) continue;
		const url = REDDIT.site + permalink;
		if (child.kind === 't3') posts.push(parsePost(d, id, url));
		else if (child.kind === 't1') posts.push(parseComment(d, id, url));
	}
	const after = json?.data?.after;
	return { posts, next: typeof after === 'string' && after ? after : null };
}

const requestInit = (): RequestInit => ({ credentials: 'include', headers: { Accept: 'application/json' } });

async function whoAmI(deps: SyncDeps): Promise<string> {
	const res = await deps.fetchFn(REDDIT.meUrl, requestInit());
	checkListStatus(res.status, 'Reddit');
	let json: any;
	try { json = await res.json(); } catch { throw new SyncStop('signed-out', SIGNED_OUT_MESSAGE); }
	const name = parseMe(json);
	if (!name) throw new SyncStop('signed-out', SIGNED_OUT_MESSAGE);
	return name;
}

export function redditSource(): ListSource {
	return {
		service: 'reddit',
		async lists(deps) {
			const name = await whoAmI(deps);
			return [{
				key: REDDIT.listKey,
				async fetchPage(cursor) {
					const after = cursor ? `&after=${encodeURIComponent(cursor)}` : '';
					const url = `${REDDIT.savedUrl(name)}?limit=${REDDIT.pageSize}&raw_json=1${after}`;
					const res = await deps.fetchFn(url, requestInit());
					checkListStatus(res.status, 'Reddit');
					let json: any;
					try { json = await res.json(); } catch { throw new SyncStop('error', 'Reddit sent something unreadable'); }
					return parseSavedListing(json);
				},
			}];
		},
	};
}

export const runRedditSync = (deps: SyncDeps, kind: ListRunKind) => runListSync(deps, redditSource(), kind);
