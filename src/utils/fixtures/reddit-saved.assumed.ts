// ASSUMED SHAPE, not recorded from a live response. Replace with a trimmed real
// response after the live probe (see the plan Run log).
export const redditSavedAssumed = {
	"_note": "ASSUMED SHAPE from Reddit's public listing format. Not recorded from a live response (Reddit is blocked in the probe browser, 2026-12-10). Replace with a trimmed real response after the live probe.",
	"kind": "Listing",
	"data": {
		"after": "t3_link01",
		"children": [
			{
				"kind": "t3",
				"data": {
					"name": "t3_self01",
					"title": "A self post title",
					"subreddit": "examplesub",
					"author": "example_author",
					"is_self": true,
					"selftext": "Body of the self post.",
					"url": "https://www.reddit.com/r/examplesub/comments/self01/a_self_post_title/",
					"permalink": "/r/examplesub/comments/self01/a_self_post_title/"
				}
			},
			{
				"kind": "t3",
				"data": {
					"name": "t3_link01",
					"title": "A link post title",
					"subreddit": "othersub",
					"author": "other_author",
					"is_self": false,
					"selftext": "",
					"url": "https://example.com/some-article",
					"permalink": "/r/othersub/comments/link01/a_link_post_title/"
				}
			},
			{
				"kind": "t1",
				"data": {
					"name": "t1_cmt01",
					"author": "commenter",
					"subreddit": "examplesub",
					"link_title": "A self post title",
					"body": "Body of the saved comment.",
					"permalink": "/r/examplesub/comments/self01/a_self_post_title/cmt01/"
				}
			},
			{
				"kind": "t3",
				"data": {
					"title": "A broken child with no name and no permalink",
					"subreddit": "examplesub",
					"author": "nobody"
				}
			}
		]
	}
};
