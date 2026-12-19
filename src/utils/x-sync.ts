// READ-581: bring the user's X (Twitter) bookmarks, bookmark folders and, when
// switched on, likes into LazyReader from inside their own signed-in browser,
// each post sent with its text. A bookmarked post that is part of its author's
// own thread is sent as the whole thread. Runs in the service worker on the
// shared list runner (sync-list.ts).
//
// The login cookies stay in the browser: calls go with credentials 'include'.
// The ct0 cookie (X's own csrf value) is read only to echo it back to x.com in
// the x-csrf-token header, as X's web page does, and twid only for the user id
// Likes needs. Neither is stored, logged or sent to LazyReader.
//
// Session config is read once per run from X's own web bundle: the public web
// bearer and, per operation, its current queryId and feature switch names.
// Whatever is not found there falls back to the constants below.
//
// ASSUMED SHAPES (from X's web client as described in the approach notes; not
// yet probed live, X was signed out in the probe browser, 2026-12-10):
//   GET https://x.com/i/bookmarks (HTML) loads
//     https://abs.twimg.com/responsive-web/client-web/main.<hash>.js
//   main.js holds the bearer "AAAAAAAAAAAAAAAAAAAAA..." and per operation
//     {queryId:"..",operationName:"<Op>",operationType:"query",
//      metadata:{featureSwitches:[..],fieldToggles:[..]}}
//   GET https://x.com/i/api/graphql/<queryId>/<Op>?variables=&features=[&fieldToggles=]
//     Bookmarks              -> data.bookmark_timeline_v2.timeline.instructions
//     BookmarkFolderTimeline -> data.bookmark_collection_timeline.timeline.instructions
//     Likes                  -> data.user.result.timeline.timeline.instructions
//     TweetDetail            -> data.threaded_conversation_with_injections_v2.instructions
//     BookmarkFoldersSlice   -> data.viewer.user_results.result.bookmark_collections_slice
//                               { items: [{ id, name }], slice_info: { next_cursor } }
//   instructions[].entries[]: content.itemContent.tweet_results.result (a Tweet,
//     or TweetWithVisibilityResults holding .tweet), content.items[].item.itemContent
//     in modules, and a 'cursor-bottom-' entry whose content.value is the next page.
//   A feature switch X wants and did not get: 400 with
//     "The following features cannot be null: a, b".
import { loadState, type SyncDeps, type SyncPost } from './sync-core';
import {
	SyncStop, checkListStatus, runListSync, titleFrom,
	type ListPage, type ListRunKind, type ListRunResult, type ListSource, type SyncList,
} from './sync-list';

export const X_SITE = 'https://x.com';
export const X_BOOKMARKS_PAGE = 'https://x.com/i/bookmarks';
export const X_GRAPHQL = 'https://x.com/i/api/graphql';
export const X_SITE_NAME = 'X';
export const X_PAGE_SIZE = 100;
export const X_FOLDER_PAGES = 10;
export const X_THREAD_GAP_MS = 1500;
export const X_THREAD_MAX_FAILS = 2;
export const X_SIGNED_OUT = 'Sign in to X in this browser';

// X's public web-app bearer, used when the bundle cannot be read.
export const X_FALLBACK_BEARER = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

export type XOperation = 'Bookmarks' | 'BookmarkFoldersSlice' | 'BookmarkFolderTimeline' | 'Likes' | 'TweetDetail';
export const X_OPERATIONS: XOperation[] = ['Bookmarks', 'BookmarkFoldersSlice', 'BookmarkFolderTimeline', 'Likes', 'TweetDetail'];

// queryIds X's web client has used, for when the bundle cannot be read. None is
// known for the folder list or Likes: without the bundle there are no folders,
// and a likes list stops with a message.
export const X_FALLBACK_QUERY_IDS: Record<XOperation, string | null> = {
	Bookmarks: 'xLjCVTqYWz8CGSprLU349w',
	BookmarkFoldersSlice: null,
	BookmarkFolderTimeline: 'e1T8IKkMr-8iQk7tNOyD_g',
	Likes: null,
	TweetDetail: '_8aYOgEDz35BrBcBal1-_w',
};

// Feature switches X's own web page sends as false (seen in its recorded
// requests). Every other switch a bundle names is sent as true.
export const X_FEATURES_OFF = new Set([
	'verified_phone_label_enabled',
	'responsive_web_graphql_skip_user_profile_image_extensions_enabled',
	'tweet_awards_web_tipping_enabled',
	'creator_subscriptions_quote_tweet_preview_enabled',
	'responsive_web_enhance_cards_enabled',
	'rweb_video_screen_enabled',
	'premium_content_api_read_enabled',
	'responsive_web_grok_analyze_button_fetch_trends_enabled',
	'responsive_web_jetfuel_frame',
	'responsive_web_grok_show_grok_translated_post',
]);

// Used when the bundle gave no switch names for an operation (X has asked for these).
const DEFAULT_FEATURE_NAMES = [
	'graphql_timeline_v2_bookmark_timeline', 'rweb_tipjar_consumption_enabled', 'responsive_web_graphql_exclude_directive_enabled',
	'verified_phone_label_enabled', 'creator_subscriptions_tweet_preview_api_enabled', 'responsive_web_graphql_timeline_navigation_enabled',
	'responsive_web_graphql_skip_user_profile_image_extensions_enabled', 'communities_web_enable_tweet_community_results_fetch',
	'c9s_tweet_anatomy_moderator_badge_enabled', 'articles_preview_enabled', 'tweetypie_unmention_optimization_enabled',
	'responsive_web_edit_tweet_api_enabled', 'graphql_is_translatable_rweb_tweet_is_translatable_enabled', 'view_counts_everywhere_api_enabled',
	'longform_notetweets_consumption_enabled', 'responsive_web_twitter_article_tweet_consumption_enabled', 'tweet_awards_web_tipping_enabled',
	'creator_subscriptions_quote_tweet_preview_enabled', 'freedom_of_speech_not_reach_fetch_enabled', 'standardized_nudges_misinfo',
	'tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled', 'rweb_video_timestamps_enabled',
	'longform_notetweets_rich_text_read_enabled', 'longform_notetweets_inline_media_enabled', 'responsive_web_enhance_cards_enabled',
	'rweb_video_screen_enabled', 'profile_label_improvements_pcf_label_in_post_enabled', 'premium_content_api_read_enabled',
	'responsive_web_grok_analyze_button_fetch_trends_enabled', 'responsive_web_grok_analyze_post_followups_enabled', 'responsive_web_jetfuel_frame',
	'responsive_web_grok_share_attachment_enabled', 'responsive_web_grok_show_grok_translated_post',
	'responsive_web_grok_analysis_button_from_backend', 'responsive_web_grok_image_annotation_enabled',
];

/** Pure: each switch name to a boolean (true unless X's page sends it as false); the built-in set when none are given. */
export function buildFeatures(names: string[] | null): Record<string, boolean> {
	const out: Record<string, boolean> = {};
	for (const name of names ?? DEFAULT_FEATURE_NAMES) out[name] = !X_FEATURES_OFF.has(name);
	return out;
}

// TweetDetail field toggles as X's page sends them; a bundle name not listed here goes as false.
export const X_FIELD_TOGGLES: Record<string, boolean> = {
	withArticleRichContentState: true,
	withArticlePlainText: false,
	withGrokAnalyze: false,
	withDisallowedReplyControls: false,
};

const OP_LABEL: Record<XOperation, string> = {
	Bookmarks: 'bookmarks',
	BookmarkFoldersSlice: 'bookmark folders',
	BookmarkFolderTimeline: 'a bookmark folder',
	Likes: 'likes',
	TweetDetail: 'threads',
};

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** Pure: the main web bundle's URL from the bookmarks page HTML. */
export function parseMainScriptUrl(html: string): string | null {
	const m = String(html ?? '').match(/https:\/\/abs\.twimg\.com\/responsive-web\/client-web(?:-legacy)?\/main\.[\w-]+\.js/);
	return m ? m[0] : null;
}

export interface BundleOperation {
	queryId: string;
	featureSwitches: string[] | null;
	fieldToggles: string[] | null;
}

export interface BundleConfig {
	bearer: string | null;
	ops: Partial<Record<XOperation, BundleOperation>>;
}

// The object literal around position `at`: back to its '{', forward to the brace
// that closes it. Operation objects hold only strings and string arrays, so
// counting braces is enough.
function objectAround(js: string, at: number): string | null {
	const start = js.lastIndexOf('{', at);
	if (start < 0) return null;
	const end = Math.min(js.length, start + 20000);
	let depth = 0;
	for (let i = start; i < end; i++) {
		const c = js[i];
		if (c === '{') depth++;
		else if (c === '}' && --depth === 0) return js.slice(start, i + 1);
	}
	return null;
}

function stringList(obj: string, key: string): string[] | null {
	const m = obj.match(new RegExp(`["']?${key}["']?\\s*:\\s*\\[([^\\]]*)\\]`));
	if (!m) return null;
	const out: string[] = [];
	const re = /["']([\w.-]+)["']/g;
	let x: RegExpExecArray | null;
	while ((x = re.exec(m[1]))) out.push(x[1]);
	return out;
}

/** Pure: the bearer and, per operation, queryId plus switch names from main.js. Missing ones are left out. */
export function parseBundleConfig(js: string): BundleConfig {
	const src = String(js ?? '');
	const bearer = src.match(/AAAAAAAAAAAAAAAAAAAAA[A-Za-z0-9%]{30,}/);
	const ops: BundleConfig['ops'] = {};
	for (const op of X_OPERATIONS) {
		const named = new RegExp(`["']?operationName["']?\\s*:\\s*["']${op}["']`).exec(src);
		if (!named) continue;
		const obj = objectAround(src, named.index);
		const id = obj?.match(/["']?queryId["']?\s*:\s*["']([\w-]+)["']/);
		if (!obj || !id) continue;
		ops[op] = { queryId: id[1], featureSwitches: stringList(obj, 'featureSwitches'), fieldToggles: stringList(obj, 'fieldToggles') };
	}
	return { bearer: bearer ? bearer[0] : null, ops };
}

export interface XOpConfig {
	queryId: string | null;
	features: Record<string, boolean>;
	fieldToggles: Record<string, boolean> | null;
}

export interface XSession {
	bearer: string;
	csrf: string;
	ops: Record<XOperation, XOpConfig>;
}

/** Pure: one run's request config from what the bundle gave (null: nothing) and the fallbacks. */
export function sessionFrom(bundle: BundleConfig | null, csrf: string): XSession {
	const ops = {} as Record<XOperation, XOpConfig>;
	for (const op of X_OPERATIONS) {
		const found = bundle?.ops[op];
		let fieldToggles: Record<string, boolean> | null = null;
		if (found?.fieldToggles?.length) {
			fieldToggles = {};
			for (const name of found.fieldToggles) fieldToggles[name] = X_FIELD_TOGGLES[name] ?? false;
		} else if (op === 'TweetDetail' && !found) fieldToggles = { ...X_FIELD_TOGGLES };
		ops[op] = {
			queryId: found?.queryId ?? X_FALLBACK_QUERY_IDS[op],
			features: buildFeatures(found?.featureSwitches ?? null),
			fieldToggles,
		};
	}
	return { bearer: bundle?.bearer ?? X_FALLBACK_BEARER, csrf, ops };
}

/** Pure: the GraphQL GET URL of one operation. */
export function graphqlUrl(queryId: string, op: XOperation, variables: object, features: object, fieldToggles: object | null): string {
	const enc = (o: object) => encodeURIComponent(JSON.stringify(o));
	let url = `${X_GRAPHQL}/${queryId}/${op}?variables=${enc(variables)}&features=${enc(features)}`;
	if (fieldToggles && Object.keys(fieldToggles).length) url += `&fieldToggles=${enc(fieldToggles)}`;
	return url;
}

/** Pure: the switch names a 400 body says "cannot be null", [] when it says nothing of the kind. */
export function missingFeatures(body: string): string[] {
	const m = String(body ?? '').match(/features cannot be null:\s*([\w\s,]+)/i);
	return m ? m[1].split(',').map((s) => s.trim()).filter((s) => /^\w+$/.test(s)) : [];
}

/** Pure: the numeric user id from the twid cookie ("u%3D123" or "u=123"). */
export function parseTwid(value: string | null | undefined): string | null {
	if (!value) return null;
	let s = value;
	try { s = decodeURIComponent(value); } catch { /* keep the raw value */ }
	const m = s.match(/u=(\d+)/);
	return m ? m[1] : null;
}

export interface XTweet {
	id: string;
	userId: string | null;
	screenName: string;
	name: string;
	// The post's own words, links expanded.
	ownText: string;
	// ownText plus the quoted post as a "> " block.
	text: string;
	// READ-632: the photos of this post (not the quoted one, not a video's poster).
	images: string[];
	createdAt: string | null;
	inReplyToStatusId: string | null;
	// Part of its author's own thread: worth one TweetDetail call.
	selfThread: boolean;
}

/**
 * Pure: a post's text with each t.co link put back to the link it stands for,
 * the given links (media, the quoted post's permalink) removed, and X's three
 * HTML entities decoded.
 */
export function expandText(text: string, urls: any[] = [], drop: string[] = []): string {
	let s = String(text ?? '');
	for (const d of [...drop].sort((a, b) => b.length - a.length)) if (d) s = s.split(d).join('');
	const pairs = urls.map((u) => [str(u?.url), str(u?.expanded_url)]).filter(([a, b]) => a && b).sort((a, b) => b[0].length - a[0].length);
	for (const [short, long] of pairs) s = s.split(short).join(long);
	s = s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
	return s.replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
}

function quoteBlock(q: XTweet): string {
	const lines = q.ownText ? q.ownText.split('\n') : [''];
	if (q.screenName) lines[0] = q.ownText ? `@${q.screenName}: ${lines[0]}` : `@${q.screenName}`;
	return lines.map((l) => `> ${l}`.trimEnd()).join('\n');
}

/** Pure: one tweet_results.result to a tweet, null for a tombstone, an unavailable post or anything without a rest_id. */
export function parseTweet(raw: any, depth = 0): XTweet | null {
	const r = raw && (raw.__typename === 'TweetWithVisibilityResults' || (raw.tweet && !raw.rest_id)) ? raw.tweet : raw;
	if (!r || typeof r !== 'object' || r.__typename === 'TweetTombstone' || r.__typename === 'TweetUnavailable') return null;
	const id = str(r.rest_id);
	if (!/^\d+$/.test(id)) return null;
	const u = r.core?.user_results?.result ?? {};
	const legacy = r.legacy ?? {};
	const note = r.note_tweet?.note_tweet_results?.result;
	const userId = str(u.rest_id) || str(legacy.user_id_str) || null;
	const quoted = depth === 0 ? parseTweet(r.quoted_status_result?.result, depth + 1) : null;
	const drop = [...arr(legacy.extended_entities?.media), ...arr(legacy.entities?.media)].map((m) => str(m?.url));
	if (quoted) drop.push(str(legacy.quoted_status_permalink?.url));
	const urls = [...arr(legacy.entities?.urls), ...arr(note?.entity_set?.urls)];
	const ownText = expandText(str(note?.text) || str(legacy.full_text) || str(r.details?.full_text), urls, drop);
	const conversation = str(legacy.conversation_id_str);
	return {
		id,
		userId,
		screenName: str(u.core?.screen_name) || str(u.legacy?.screen_name),
		name: str(u.core?.name) || str(u.legacy?.name),
		ownText,
		text: quoted ? [ownText, quoteBlock(quoted)].filter(Boolean).join('\n\n') : ownText,
		images: arr(legacy.extended_entities?.media).filter((m) => m?.type === 'photo').map((m) => str(m.media_url_https)).filter(Boolean),
		createdAt: str(legacy.created_at) || null,
		inReplyToStatusId: str(legacy.in_reply_to_status_id_str) || null,
		selfThread: !!legacy.self_thread || (!!conversation && conversation !== id && !!userId && str(legacy.in_reply_to_user_id_str) === userId),
	};
}

// The first `instructions` array under a response's data, wherever X nests it.
function findInstructions(node: any, depth = 0): any[] {
	if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 8) return [];
	if (Array.isArray(node.instructions)) return node.instructions;
	for (const key of Object.keys(node)) {
		const found = findInstructions(node[key], depth + 1);
		if (found.length) return found;
	}
	return [];
}

function entriesOf(json: any): any[] {
	const out: any[] = [];
	for (const ins of findInstructions(json?.data ?? json)) {
		out.push(...arr(ins?.entries));
		if (ins?.entry) out.push(ins.entry);
	}
	return out;
}

const isPromoted = (entryId: unknown, itemContent: any) => str(entryId).startsWith('promoted') || !!itemContent?.promotedMetadata;

/**
 * Pure: one Bookmarks, folder or Likes page to its tweets and the next cursor.
 * X keeps sending a bottom cursor past the end, so a page with no tweet entry
 * ends the list (next null).
 */
export function parseTimeline(json: any): { tweets: XTweet[]; next: string | null } {
	const tweets: XTweet[] = [];
	let next: string | null = null;
	let tweetEntries = 0;
	const take = (entryId: unknown, ic: any) => {
		if (!ic?.tweet_results) return;
		tweetEntries++;
		if (isPromoted(entryId, ic)) return;
		const t = parseTweet(ic.tweet_results.result);
		if (t && !tweets.some((x) => x.id === t.id)) tweets.push(t);
	};
	for (const entry of entriesOf(json)) {
		const c = entry?.content;
		if (str(entry?.entryId).startsWith('cursor-bottom-')) next = str(c?.value) || str(c?.itemContent?.value) || null;
		else if (c?.itemContent) take(entry.entryId, c.itemContent);
		else for (const it of arr(c?.items)) take(it?.entryId ?? entry.entryId, it?.item?.itemContent);
	}
	return { tweets, next: tweetEntries ? next : null };
}

export interface XFolder {
	id: string;
	name: string;
}

/** Pure: one BookmarkFoldersSlice answer to folders and the next slice cursor. */
export function parseFolders(json: any): { folders: XFolder[]; next: string | null } {
	const slice = json?.data?.viewer?.user_results?.result?.bookmark_collections_slice;
	const folders: XFolder[] = [];
	for (const it of arr(slice?.items)) {
		const id = str(it?.id) || (typeof it?.id === 'number' ? String(it.id) : '');
		if (!/^[\w-]+$/.test(id)) continue;
		folders.push({ id, name: str(it?.name).trim() || 'X folder' });
	}
	return { folders, next: str(slice?.slice_info?.next_cursor) || null };
}

const sameAuthor = (a: XTweet, b: XTweet) =>
	a.userId && b.userId ? a.userId === b.userId : !!a.screenName && a.screenName.toLowerCase() === b.screenName.toLowerCase();

/**
 * Pure: the author's own run around the focal post in a TweetDetail answer, in
 * conversation order. Back through the top-level ancestors while they are by the
 * author, then forward through the first reply module that starts with the
 * author answering the focal post, stopping at the first other author. [] when
 * the focal post is not in the answer.
 */
export function parseThread(json: any, focalId: string): XTweet[] {
	const rows: Array<{ t: XTweet; module: number }> = [];
	let module = 0;
	for (const entry of entriesOf(json)) {
		const c = entry?.content;
		if (c?.itemContent) {
			const t = parseTweet(c.itemContent.tweet_results?.result);
			if (t) rows.push({ t, module: 0 });
		} else if (Array.isArray(c?.items)) {
			module++;
			for (const it of c.items) {
				const t = parseTweet(it?.item?.itemContent?.tweet_results?.result);
				if (t) rows.push({ t, module });
			}
		}
	}
	const at = rows.findIndex((r) => r.t.id === focalId);
	if (at < 0) return [];
	const focal = rows[at].t;
	const before: XTweet[] = [];
	for (let i = at - 1; i >= 0 && rows[i].module === 0 && sameAuthor(rows[i].t, focal); i--) before.unshift(rows[i].t);
	const after: XTweet[] = [];
	for (let m = 1; m <= module; m++) {
		const items = rows.filter((r) => r.module === m).map((r) => r.t);
		if (!items.length || !sameAuthor(items[0], focal)) continue;
		if (items[0].inReplyToStatusId && items[0].inReplyToStatusId !== focalId) continue;
		for (const t of items) {
			if (!sameAuthor(t, focal)) break;
			after.push(t);
		}
		break;
	}
	const seen = new Set<string>();
	return [...before, focal, ...after].filter((t) => !seen.has(t.id) && !!seen.add(t.id));
}

const byline = (t: XTweet) => (t.screenName ? (t.name ? `${t.name} (@${t.screenName})` : `@${t.screenName}`) : t.name || 'Post on X');

/** Pure: a tweet as the post LazyReader gets (link, title, text with the author line). */
export function toPost(t: XTweet, tags?: string[]): SyncPost {
	const post: SyncPost = {
		id: t.id,
		url: t.screenName ? `${X_SITE}/${t.screenName}/status/${t.id}` : `${X_SITE}/i/web/status/${t.id}`,
		title: titleFrom(t.ownText || t.text, t.screenName ? `Post by @${t.screenName}` : 'Post on X'),
		siteName: X_SITE_NAME,
		text: t.text ? `${byline(t)}\n\n${t.text}` : byline(t),
	};
	if (t.images.length) post.images = t.images;
	if (tags?.length) post.tags = tags;
	return post;
}

/** Pure: the bookmarked post carrying its whole thread; the link stays the bookmarked post's, the title comes from the first post. */
export function threadPost(post: SyncPost, thread: XTweet[]): SyncPost {
	const head = thread[0];
	const body = thread.map((t) => t.text).filter(Boolean).join('\n\n');
	const images = thread.flatMap((t) => t.images);
	return { ...post, title: titleFrom(head.ownText, post.title), text: `${byline(head)}\n\n${body}`, ...(images.length ? { images } : {}) };
}

export const threadVariables = (id: string) => ({
	focalTweetId: id,
	with_rux_injections: false,
	rankingMode: 'Relevance',
	includePromotedContent: false,
	withCommunity: true,
	withQuickPromoteEligibilityTweetFields: false,
	withBirdwatchNotes: false,
	withVoice: false,
	withV2Timeline: true,
});

const headers = (s: XSession): Record<string, string> => ({
	authorization: `Bearer ${s.bearer}`,
	'x-csrf-token': s.csrf,
	'x-twitter-active-user': 'yes',
	'x-twitter-auth-type': 'OAuth2Session',
	'content-type': 'application/json',
});

// One GraphQL GET. Features rule: when X answers 400 naming switches that
// "cannot be null", those names are added as false (an unknown switch turned
// off asks for the plainer shape this parser already reads) and kept for the
// rest of the run on that operation; the request is retried once, and a second
// 400 stops like any other error.
async function xGet(deps: SyncDeps, s: XSession, op: XOperation, variables: object): Promise<any> {
	const cfg = s.ops[op];
	if (!cfg.queryId) throw new SyncStop('error', `Could not find how X reads ${OP_LABEL[op]} right now. Try again later.`);
	const call = async () => {
		const res = await deps.fetchFn(graphqlUrl(cfg.queryId!, op, variables, cfg.features, cfg.fieldToggles), { credentials: 'include', headers: headers(s) });
		return { status: res.status, body: await res.text().catch(() => '') };
	};
	let res = await call();
	if (res.status === 400) {
		const missing = missingFeatures(res.body);
		if (missing.length) {
			for (const name of missing) cfg.features[name] = false;
			res = await call();
		}
	}
	checkListStatus(res.status, 'X');
	let json: any;
	try { json = JSON.parse(res.body); } catch { throw new SyncStop('error', 'X sent something unreadable'); }
	const noData = !json?.data || (typeof json.data === 'object' && !Object.keys(json.data).length);
	if (Array.isArray(json?.errors) && json.errors.length && noData) {
		throw new SyncStop('error', str(json.errors[0]?.message) || 'X answered with an error');
	}
	return json;
}

// The bookmarks page, then its main bundle. Any failure: null, and the fallbacks stand.
async function readBundle(deps: SyncDeps): Promise<BundleConfig | null> {
	try {
		const page = await deps.fetchFn(X_BOOKMARKS_PAGE, { credentials: 'include' });
		if (!page.ok) return null;
		const src = parseMainScriptUrl(await page.text());
		if (!src) return null;
		const js = await deps.fetchFn(src, { credentials: 'omit' });
		return js.ok ? parseBundleConfig(await js.text()) : null;
	} catch {
		return null;
	}
}

// Folders are an X Premium feature, and the folder list may have no known
// queryId: any failure but a sign-out means no folder lists this run.
async function readFolders(deps: SyncDeps, s: XSession): Promise<XFolder[]> {
	if (!s.ops.BookmarkFoldersSlice.queryId) return [];
	const out: XFolder[] = [];
	let cursor: string | null = null;
	try {
		for (let i = 0; i < X_FOLDER_PAGES; i++) {
			const page = parseFolders(await xGet(deps, s, 'BookmarkFoldersSlice', cursor ? { cursor } : {}));
			for (const f of page.folders) if (!out.some((x) => x.id === f.id)) out.push(f);
			if (!page.next || page.next === cursor) break;
			cursor = page.next;
		}
	} catch (e) {
		if (e instanceof SyncStop && e.reason === 'signed-out') throw e;
		return [];
	}
	return out;
}

async function readCookie(deps: SyncDeps, name: string): Promise<string | null> {
	if (!deps.cookie) return null;
	try { return (await deps.cookie(X_SITE, name)) || null; } catch { return null; }
}

export interface XSource extends ListSource {
	// Thread posts sent without their thread this run (a failed TweetDetail, or
	// thread reads given up after X_THREAD_MAX_FAILS failures in a row).
	threadsMissed(): number;
}

export function xSource(): XSource {
	let session: XSession | null = null;
	let threads = true;
	// Ids flagged as part of a self-thread by the list pages of this run.
	const threadIds = new Set<string>();
	let missed = 0;
	let missedByRun: number | null = null;
	let failsInRow = 0;

	const timeline = (deps: SyncDeps, key: string, op: XOperation, extra: object, tags?: string[]): SyncList => ({
		key,
		async fetchPage(cursor): Promise<ListPage> {
			const variables = { ...extra, count: X_PAGE_SIZE, ...(cursor ? { cursor } : {}), includePromotedContent: false };
			const page = parseTimeline(await xGet(deps, session!, op, variables));
			for (const t of page.tweets) if (t.selfThread) threadIds.add(t.id);
			return { posts: page.tweets.map((t) => toPost(t, tags)), next: page.next };
		},
	});

	return {
		service: 'x',
		resendPictures: true,
		threadsMissed: () => missedByRun ?? missed,
		// READ-632: a thread the resend cannot read is no miss of this run.
		beforeResend() { missedByRun = missed; },
		async lists(deps) {
			const state = await loadState(deps.store, 'x');
			const likes = state.options?.likes === true;
			threads = state.options?.threads !== false;
			threadIds.clear();
			missed = 0;
			missedByRun = null;
			failsInRow = 0;
			const csrf = await readCookie(deps, 'ct0');
			if (!csrf) throw new SyncStop('signed-out', X_SIGNED_OUT);
			const userId = likes ? parseTwid(await readCookie(deps, 'twid')) : null;
			if (likes && !userId) throw new SyncStop('signed-out', X_SIGNED_OUT);
			session = sessionFrom(await readBundle(deps), csrf);
			// Tagged lists first: a post in a folder is sent once, with its folder tag.
			const out: SyncList[] = (await readFolders(deps, session)).map((f) =>
				timeline(deps, `folder:${f.id}`, 'BookmarkFolderTimeline', { bookmark_collection_id: f.id }, [f.name]));
			out.push(timeline(deps, 'bookmarks', 'Bookmarks', {}));
			if (likes) out.push(timeline(deps, 'likes', 'Likes', { userId }));
			return out;
		},
		async finishPost(deps, post) {
			if (!threads || !session || !threadIds.has(post.id)) return post;
			if (failsInRow >= X_THREAD_MAX_FAILS) { missed++; return post; }
			await deps.sleep(X_THREAD_GAP_MS);
			try {
				const thread = parseThread(await xGet(deps, session, 'TweetDetail', threadVariables(post.id)), post.id);
				if (thread.length < 2) throw new Error('no thread in the answer');
				failsInRow = 0;
				return threadPost(post, thread);
			} catch {
				// Never lose the post: send the single post and count the miss.
				// X may want an x-client-transaction-id header here, which we do not send.
				missed++;
				failsInRow++;
				return post;
			}
		},
	};
}

export async function runXSync(deps: SyncDeps, kind: ListRunKind): Promise<ListRunResult & { threadsMissed: number }> {
	const source = xSource();
	const out = await runListSync(deps, source, kind);
	return { ...out, threadsMissed: source.threadsMissed() };
}
