// ASSUMED SHAPE, not recorded from a live response. Replace with trimmed real
// responses after the live probe. Every user, id and text here is made up.
export const xTimelineAssumed = {
	"_note": "ASSUMED SHAPE, not recorded live (X was signed out in the probe browser, 2026-12-10). Synthetic data in the shape of X's web GraphQL answers. Replace with trimmed real responses after the live probe.",

	// GET https://x.com/i/bookmarks: only the script tag matters.
	"bookmarksHtml": '<!DOCTYPE html><html><head><link rel="preload" as="script" href="https://abs.twimg.com/responsive-web/client-web/vendor.0f0f0f0f.js"></head><body><script type="text/javascript" charset="utf-8" nonce="fixture" src="https://abs.twimg.com/responsive-web/client-web/main.a1b2c3d4.js"></script></body></html>',

	// A snippet of main.<hash>.js: the web bearer and some operations, one with
	// operationName before queryId, one without metadata, one decoy name.
	"mainJs": '(self.webpackChunk=self.webpackChunk||[]).push([["main"],{11:e=>{e.exports={queryId:"bmFixQ1",operationName:"Bookmarks",operationType:"query",metadata:{featureSwitches:["graphql_timeline_v2_bookmark_timeline","verified_phone_label_enabled","fixture_new_switch"],fieldToggles:[]}}},12:e=>{e.exports={operationName:"Likes",queryId:"lkFixQ2",operationType:"query",metadata:{featureSwitches:["rweb_tipjar_consumption_enabled"],fieldToggles:["withArticlePlainText"]}}},13:e=>{e.exports={queryId:"fsFixQ3",operationName:"BookmarkFoldersSlice",operationType:"query"}},14:e=>{e.exports={queryId:"ftFixQ4",operationName:"BookmarkFolderTimeline",operationType:"query",metadata:{featureSwitches:["responsive_web_enhance_cards_enabled"],fieldToggles:[]}}},15:e=>{e.exports={queryId:"tdFixQ5",operationName:"TweetDetail",operationType:"query",metadata:{featureSwitches:["longform_notetweets_consumption_enabled"],fieldToggles:["withArticleRichContentState","withGrokAnalyze"]}}},16:e=>{e.exports={queryId:"decoyQ6",operationName:"BookmarksAll",operationType:"query"}}}]);const a="Bearer AAAAAAAAAAAAAAAAAAAAAFixtureBearerNotReal0000%3DFixtureSecondPartNotReal1111";',

	// The bearer in mainJs above.
	"bearer": "AAAAAAAAAAAAAAAAAAAAAFixtureBearerNotReal0000%3DFixtureSecondPartNotReal1111",

	// Bookmarks page: a plain post (user in legacy), a note post that is part of a
	// self-thread (user in the newer core placement), a post with t.co links,
	// media and a quoted post, a TweetWithVisibilityResults wrapper, a tombstone,
	// a promoted entry, and the cursor entries.
	"bookmarks": {
		"data": {
			"bookmark_timeline_v2": {
				"timeline": {
					"instructions": [
						{
							"type": "TimelineAddEntries",
							"entries": [
								{
									"entryId": "tweet-1001",
									"sortIndex": "1900",
									"content": {
										"entryType": "TimelineTimelineItem",
										"itemContent": {
											"itemType": "TimelineTweet",
											"tweet_results": {
												"result": {
													"__typename": "Tweet",
													"rest_id": "1001",
													"core": { "user_results": { "result": { "__typename": "User", "rest_id": "501", "legacy": { "screen_name": "example_writer", "name": "Example Writer" } } } },
													"legacy": {
														"id_str": "1001",
														"created_at": "Tue Dec 01 10:00:00 +0000 2026",
														"full_text": "Notes on reading &amp; writing",
														"conversation_id_str": "1001",
														"user_id_str": "501",
														"entities": { "urls": [] }
													}
												}
											}
										}
									}
								},
								{
									"entryId": "tweet-1002",
									"sortIndex": "1899",
									"content": {
										"entryType": "TimelineTimelineItem",
										"itemContent": {
											"itemType": "TimelineTweet",
											"tweet_results": {
												"result": {
													"__typename": "Tweet",
													"rest_id": "1002",
													"core": { "user_results": { "result": { "__typename": "User", "rest_id": "501", "core": { "screen_name": "example_writer", "name": "Example Writer" } } } },
													"note_tweet": {
														"note_tweet_results": {
															"result": {
																"text": "A long post that goes past the limit.\n\nSecond paragraph with a link https://t.co/nnnnnnnnnn",
																"entity_set": { "urls": [{ "url": "https://t.co/nnnnnnnnnn", "expanded_url": "https://example.org/long" }] }
															}
														}
													},
													"legacy": {
														"id_str": "1002",
														"created_at": "Tue Dec 01 09:00:00 +0000 2026",
														"full_text": "A long post that goes past the limit. https://t.co/tttttttttt",
														"conversation_id_str": "999",
														"in_reply_to_status_id_str": "1000",
														"in_reply_to_user_id_str": "501",
														"user_id_str": "501",
														"self_thread": { "id_str": "1000" },
														"entities": { "urls": [] }
													}
												}
											}
										}
									}
								},
								{
									"entryId": "tweet-1006",
									"sortIndex": "1898",
									"content": {
										"entryType": "TimelineTimelineItem",
										"itemContent": {
											"itemType": "TimelineTweet",
											"tweet_results": {
												"result": {
													"__typename": "Tweet",
													"rest_id": "1006",
													"core": { "user_results": { "result": { "__typename": "User", "rest_id": "502", "legacy": { "screen_name": "link_sharer", "name": "Link Sharer" } } } },
													"quoted_status_result": {
														"result": {
															"__typename": "Tweet",
															"rest_id": "1500",
															"core": { "user_results": { "result": { "__typename": "User", "rest_id": "503", "legacy": { "screen_name": "quoted_person", "name": "Quoted Person" } } } },
															"legacy": { "id_str": "1500", "full_text": "The quoted post\nwith two lines", "conversation_id_str": "1500", "entities": { "urls": [] } }
														}
													},
													"legacy": {
														"id_str": "1006",
														"created_at": "Mon Nov 30 08:00:00 +0000 2026",
														"full_text": "Worth a read https://t.co/aaaaaaaaaa and the post below https://t.co/qqqqqqqqqq https://t.co/mmmmmmmmmm",
														"conversation_id_str": "1006",
														"is_quote_status": true,
														"quoted_status_permalink": { "url": "https://t.co/qqqqqqqqqq", "expanded": "https://twitter.com/quoted_person/status/1500" },
														"entities": {
															"urls": [
																{ "url": "https://t.co/aaaaaaaaaa", "expanded_url": "https://example.com/article", "display_url": "example.com/article" },
																{ "url": "https://t.co/qqqqqqqqqq", "expanded_url": "https://twitter.com/quoted_person/status/1500", "display_url": "x.com/quoted_person/..." }
															],
															"media": [{ "url": "https://t.co/mmmmmmmmmm", "type": "photo" }]
														},
														"extended_entities": { "media": [{ "url": "https://t.co/mmmmmmmmmm", "type": "photo" }] }
													}
												}
											}
										}
									}
								},
								{
									"entryId": "tweet-1007",
									"sortIndex": "1897",
									"content": {
										"entryType": "TimelineTimelineItem",
										"itemContent": {
											"itemType": "TimelineTweet",
											"tweet_results": {
												"result": {
													"__typename": "TweetWithVisibilityResults",
													"tweet": {
														"rest_id": "1007",
														"core": { "user_results": { "result": { "__typename": "User", "rest_id": "504", "legacy": { "screen_name": "limited_author", "name": "Limited Author" } } } },
														"legacy": { "id_str": "1007", "full_text": "Visible with limits", "conversation_id_str": "1007", "entities": { "urls": [] } }
													}
												}
											}
										}
									}
								},
								{
									"entryId": "tweet-1008",
									"sortIndex": "1896",
									"content": {
										"entryType": "TimelineTimelineItem",
										"itemContent": {
											"itemType": "TimelineTweet",
											"tweet_results": { "result": { "__typename": "TweetTombstone", "tombstone": { "text": { "text": "This post is unavailable." } } } }
										}
									}
								},
								{
									"entryId": "promoted-tweet-1009-3f2a",
									"sortIndex": "1895",
									"content": {
										"entryType": "TimelineTimelineItem",
										"itemContent": {
											"itemType": "TimelineTweet",
											"promotedMetadata": { "advertiser_results": {} },
											"tweet_results": {
												"result": {
													"__typename": "Tweet",
													"rest_id": "1009",
													"core": { "user_results": { "result": { "__typename": "User", "rest_id": "505", "legacy": { "screen_name": "some_brand", "name": "Some Brand" } } } },
													"legacy": { "id_str": "1009", "full_text": "Buy this", "conversation_id_str": "1009", "entities": { "urls": [] } }
												}
											}
										}
									}
								},
								{
									"entryId": "cursor-top-1901",
									"sortIndex": "1901",
									"content": { "entryType": "TimelineTimelineCursor", "value": "CURSOR_TOP_1", "cursorType": "Top" }
								},
								{
									"entryId": "cursor-bottom-1894",
									"sortIndex": "1894",
									"content": { "entryType": "TimelineTimelineCursor", "value": "CURSOR_BOTTOM_1", "cursorType": "Bottom" }
								}
							]
						}
					]
				}
			}
		}
	},

	// BookmarkFoldersSlice (folders are an X Premium feature).
	"folders": {
		"data": {
			"viewer": {
				"user_results": {
					"result": {
						"bookmark_collections_slice": {
							"items": [
								{ "id": "1800000000000000001", "name": "Research" },
								{ "id": "1800000000000000002", "name": "Recipes" }
							],
							"slice_info": {}
						}
					}
				}
			}
		}
	},

	// TweetDetail for focal 1002: an ancestor by someone else (999), the author's
	// own earlier post (1000), the focal post, then a module that continues the
	// author's run (1003, 1004) until another author (1005), and a reply module
	// by another author (1100).
	"thread": {
		"data": {
			"threaded_conversation_with_injections_v2": {
				"instructions": [
					{
						"type": "TimelineAddEntries",
						"entries": [
							{
								"entryId": "tweet-999",
								"content": {
									"itemContent": {
										"tweet_results": {
											"result": {
												"__typename": "Tweet",
												"rest_id": "999",
												"core": { "user_results": { "result": { "rest_id": "503", "legacy": { "screen_name": "other_person", "name": "Other Person" } } } },
												"legacy": { "id_str": "999", "full_text": "A question for everyone", "conversation_id_str": "999", "entities": { "urls": [] } }
											}
										}
									}
								}
							},
							{
								"entryId": "tweet-1000",
								"content": {
									"itemContent": {
										"tweet_results": {
											"result": {
												"__typename": "Tweet",
												"rest_id": "1000",
												"core": { "user_results": { "result": { "rest_id": "501", "legacy": { "screen_name": "example_writer", "name": "Example Writer" } } } },
												"legacy": { "id_str": "1000", "full_text": "My answer starts here", "conversation_id_str": "999", "in_reply_to_status_id_str": "999", "in_reply_to_user_id_str": "503", "entities": { "urls": [] } }
											}
										}
									}
								}
							},
							{
								"entryId": "tweet-1002",
								"content": {
									"itemContent": {
										"tweet_results": {
											"result": {
												"__typename": "Tweet",
												"rest_id": "1002",
												"core": { "user_results": { "result": { "rest_id": "501", "core": { "screen_name": "example_writer", "name": "Example Writer" } } } },
												"note_tweet": {
													"note_tweet_results": {
														"result": {
															"text": "A long post that goes past the limit.\n\nSecond paragraph with a link https://t.co/nnnnnnnnnn",
															"entity_set": { "urls": [{ "url": "https://t.co/nnnnnnnnnn", "expanded_url": "https://example.org/long" }] }
														}
													}
												},
												"legacy": { "id_str": "1002", "full_text": "A long post that goes past the limit. https://t.co/tttttttttt", "conversation_id_str": "999", "in_reply_to_status_id_str": "1000", "in_reply_to_user_id_str": "501", "self_thread": { "id_str": "1000" }, "entities": { "urls": [] } }
											}
										}
									}
								}
							},
							{
								"entryId": "conversationthread-1003",
								"content": {
									"entryType": "TimelineTimelineModule",
									"items": [
										{
											"entryId": "conversationthread-1003-tweet-1003",
											"item": {
												"itemContent": {
													"tweet_results": {
														"result": {
															"__typename": "Tweet",
															"rest_id": "1003",
															"core": { "user_results": { "result": { "rest_id": "501", "legacy": { "screen_name": "example_writer", "name": "Example Writer" } } } },
															"legacy": { "id_str": "1003", "full_text": "Part three", "conversation_id_str": "999", "in_reply_to_status_id_str": "1002", "in_reply_to_user_id_str": "501", "entities": { "urls": [] } }
														}
													}
												}
											}
										},
										{
											"entryId": "conversationthread-1003-tweet-1004",
											"item": {
												"itemContent": {
													"tweet_results": {
														"result": {
															"__typename": "TweetWithVisibilityResults",
															"tweet": {
																"rest_id": "1004",
																"core": { "user_results": { "result": { "rest_id": "501", "legacy": { "screen_name": "example_writer", "name": "Example Writer" } } } },
																"legacy": { "id_str": "1004", "full_text": "Part four, the end", "conversation_id_str": "999", "in_reply_to_status_id_str": "1003", "in_reply_to_user_id_str": "501", "entities": { "urls": [] } }
															}
														}
													}
												}
											}
										},
										{
											"entryId": "conversationthread-1003-tweet-1005",
											"item": {
												"itemContent": {
													"tweet_results": {
														"result": {
															"__typename": "Tweet",
															"rest_id": "1005",
															"core": { "user_results": { "result": { "rest_id": "503", "legacy": { "screen_name": "other_person", "name": "Other Person" } } } },
															"legacy": { "id_str": "1005", "full_text": "Thanks for this", "conversation_id_str": "999", "in_reply_to_status_id_str": "1004", "in_reply_to_user_id_str": "501", "entities": { "urls": [] } }
														}
													}
												}
											}
										},
										{
											"entryId": "conversationthread-1003-cursor-showmore-1",
											"item": { "itemContent": { "itemType": "TimelineTimelineCursor", "value": "SHOW_MORE_1", "cursorType": "ShowMore" } }
										}
									]
								}
							},
							{
								"entryId": "conversationthread-1100",
								"content": {
									"entryType": "TimelineTimelineModule",
									"items": [
										{
											"entryId": "conversationthread-1100-tweet-1100",
											"item": {
												"itemContent": {
													"tweet_results": {
														"result": {
															"__typename": "Tweet",
															"rest_id": "1100",
															"core": { "user_results": { "result": { "rest_id": "503", "legacy": { "screen_name": "other_person", "name": "Other Person" } } } },
															"legacy": { "id_str": "1100", "full_text": "A reply from someone else", "conversation_id_str": "999", "in_reply_to_status_id_str": "1002", "in_reply_to_user_id_str": "501", "entities": { "urls": [] } }
														}
													}
												}
											}
										}
									]
								}
							}
						]
					}
				]
			}
		}
	},
};
