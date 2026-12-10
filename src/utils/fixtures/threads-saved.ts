// Synthetic Threads saved page. No real users or content.
// PROBED LIVE 2026-12-10 (structure only): saved_media.edges[].node.thread_items[].post,
//   page_info { end_cursor, has_next_page }, the post keys below, the application/json
//   script that holds saved_media, the DTSGInitialData and LSD token snippets.
// ASSUMED (from a competitor's approach notes, not seen live): text_post_app_info.share_info.quoted_post
//   and text_post_app_info.link_preview_attachment.url.
export const threadsSavedFixture = {
	"_note": "Synthetic. Probed live 2026-12-10: edges/thread_items/post/page_info and the script that holds saved_media. Assumed: quoted_post and link_preview_attachment.",
	"saved_media": {
		"edges": [
			{
				"node": {
					"id": "edge-1",
					"thread_type": "thread",
					"thread_items": [
						{
							"post": {
								"pk": "1001",
								"id": "1001_9001",
								"code": "CodeAAA1",
								"permalink": "https://www.threads.com/@alice_example/post/CodeAAA1",
								"user": { "username": "alice_example" },
								"caption": { "text": "First single post\nwith a second line" },
								"taken_at": 1765000000,
								"media_type": 19,
								"text_post_app_info": { "is_reply": false, "share_info": {} },
								"like_count": 3
							},
							"parent_post_unavailable_reason": null
						}
					]
				}
			},
			{
				"node": {
					"id": "edge-2",
					"thread_type": "thread",
					"thread_items": [
						{
							"post": {
								"pk": "1002",
								"id": "1002_9001",
								"code": "CodeBBB2",
								"user": { "username": "bob_example" },
								"caption": null,
								"taken_at": 1764990000,
								"media_type": 1,
								"text_post_app_info": { "is_reply": false, "share_info": {} },
								"like_count": 0
							},
							"parent_post_unavailable_reason": null
						}
					]
				}
			},
			{
				"node": {
					"id": "edge-3",
					"thread_type": "thread",
					"thread_items": [
						{
							"post": {
								"pk": "1003",
								"id": "1003_9001",
								"code": "CodeCCC3",
								"user": { "username": "carol_example" },
								"caption": { "text": "Part one of a thread" },
								"text_post_app_info": { "is_reply": false, "share_info": {} }
							},
							"parent_post_unavailable_reason": null
						},
						{
							"post": {
								"pk": "1004",
								"id": "1004_9001",
								"code": "CodeCCC4",
								"user": { "username": "carol_example" },
								"caption": { "text": "Part two of a thread" },
								"text_post_app_info": { "is_reply": true, "share_info": {} }
							},
							"parent_post_unavailable_reason": null
						}
					]
				}
			},
			{
				"node": {
					"id": "edge-4",
					"thread_type": "thread",
					"thread_items": [
						{
							"post": {
								"pk": "1005",
								"id": "1005_9001",
								"code": "CodeDDD5",
								"user": { "username": "dave_example" },
								"caption": { "text": "Quoting and linking" },
								"text_post_app_info": {
									"is_reply": false,
									"share_info": {
										"quoted_post": {
											"pk": "2001",
											"code": "CodeQQQ1",
											"user": { "username": "erin_example" },
											"caption": { "text": "The quoted words" }
										}
									},
									"link_preview_attachment": { "url": "https://example.com/an-article" }
								}
							},
							"parent_post_unavailable_reason": null
						}
					]
				}
			},
			{
				"node": {
					"id": "edge-5",
					"thread_type": "thread",
					"thread_items": [
						{
							"post": {
								"id": "no-pk-here",
								"user": { "username": "ghost_example" },
								"caption": { "text": "Broken edge with no pk and no code" }
							},
							"parent_post_unavailable_reason": null
						}
					]
				}
			}
		],
		"page_info": { "end_cursor": "cursor-2", "has_next_page": true }
	}
};

// The page's scripts, as probed live 2026-12-10: <script src> on static.cdninstagram.com, one of them
// holding the paging query's id module and its flag names (64 live, 3 here).
export const THREADS_SCRIPT_OTHER = 'https://static.cdninstagram.com/rsrc.php/v4/yA/r/other.js';
export const THREADS_SCRIPT_QUERY = 'https://static.cdninstagram.com/rsrc.php/v4/yB/r/query.js?_nc_x=a&_nc_y=b';
export const THREADS_FIXTURE_DOC_ID = '29318442074481829';
export const THREADS_FIXTURE_FLAGS = [
	'__relay_internal__pv__BarcelonaHasInlineReplyComposerrelayprovider',
	'__relay_internal__pv__BarcelonaIsLoggedInrelayprovider',
	'__relay_internal__pv__BarcelonaIsDesktoprelayprovider',
];
export const threadsQueryScript = [
	'__d("Before",[],(function(t,n,r,o,a,i){a.exports="111"}),null);',
	`__d("BarcelonaSavedPageRefetchableQuery_threadsRelayOperation",[],(function(t,n,r,o,a,i){a.exports="${THREADS_FIXTURE_DOC_ID}"}),null);`,
	'__d("BarcelonaSavedPageRefetchableQuery.threads.graphql",["BarcelonaSavedPageRefetchableQuery_threadsRelayOperation","BarcelonaHasInlineReplyComposer.relayprovider"],(function(t,n,r,o,a,i){"use strict";var e={params:{id:n("BarcelonaSavedPageRefetchableQuery_threadsRelayOperation"),name:"BarcelonaSavedPageRefetchableQuery",providedVariables:{'
		+ '__relay_internal__pv__BarcelonaHasInlineReplyComposerrelayprovider:n("BarcelonaHasInlineReplyComposer.relayprovider"),'
		+ '__relay_internal__pv__BarcelonaIsLoggedInrelayprovider:n("BarcelonaIsLoggedIn.relayprovider"),'
		+ '__relay_internal__pv__BarcelonaIsDesktoprelayprovider:n("BarcelonaIsDesktop.relayprovider")}},'
		+ 'args:[{kind:"Variable",name:"__relay_internal__pv__BarcelonaIsLoggedInrelayprovider"}]};a.exports=e}),null);',
	'__d("After",[],(function(t,n,r,o,a,i){var x="__relay_internal__pv__NotOursrelayprovider";a.exports=x}),null);',
].join('\n');

/** The /saved page as HTML: the saved_media script nested like the live page, the two token snippets and the script tags. */
export function threadsSavedHtml(
	savedMedia: any = threadsSavedFixture.saved_media,
	tokens: { dtsg: string; lsd: string } = { dtsg: 'dtsg-abc', lsd: 'lsd-xyz' },
): string {
	const tree = {
		require: [['ScheduledServerJS', 'handle', null, [{
			__bbox: {
				require: [['RelayPrefetchedStreamCache', 'next', [], [
					'adp_Query',
					{ __bbox: { result: { data: { xdt_text_app_viewer: { saved_media: savedMedia } } } } },
				]]],
			},
		}]]],
	};
	return [
		'<html><head>',
		'<script type="application/json" data-sjs>{"other":"nothing here"}</script>',
		`<script type="application/json" data-content-len="1" data-sjs>${JSON.stringify(tree)}</script>`,
		`<script>require("x",["DTSGInitialData",[],{"token":"${tokens.dtsg}"},1],["LSD",[],{"token":"${tokens.lsd}"},2]);</script>`,
		'<script src="/local.js"></script>',
		`<script src="${THREADS_SCRIPT_OTHER}" async="1" crossorigin="anonymous"></script>`,
		`<script src="${THREADS_SCRIPT_QUERY.replace(/&/g, '&amp;')}" async="1" crossorigin="anonymous"></script>`,
		'</head><body></body></html>',
	].join('\n');
}
