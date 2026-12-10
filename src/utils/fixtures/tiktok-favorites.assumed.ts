// ASSUMED SHAPES, not recorded from a live response. Synthetic users and text.
// Replace with trimmed real responses after the live probe (TikTok was signed
// out in the probe browser on 2026-12-10).
export const tiktokFavoritesAssumed = {
	"_note": "ASSUMED SHAPE from a competitor's approach notes. Not recorded live. Synthetic data only.",
	"statusCode": 0,
	"hasMore": true,
	"cursor": "1733800000000",
	"itemList": [
		{
			"id": "7300000000000000001",
			"desc": "How to fold a fitted sheet\nstep two #laundry",
			"createTime": 1733700000,
			"author": { "id": "100", "uniqueId": "folder.person", "nickname": "Folder Person" },
			"video": { "duration": 31, "cover": "https://example.invalid/cover1.jpg" },
			"stats": { "diggCount": 10, "commentCount": 1, "shareCount": 0 }
		},
		{
			"id": "7300000000000000002",
			"desc": "",
			"createTime": 1733600000,
			"author": { "id": "101", "uniqueId": "photo_person", "nickname": "Photo Person" },
			"imagePost": { "images": [{ "imageURL": { "urlList": ["https://example.invalid/img1.jpg"] } }] }
		},
		{
			"id": "not-a-number",
			"desc": "broken id",
			"author": { "uniqueId": "someone" }
		},
		{
			"id": "7300000000000000003",
			"desc": "no author on this one"
		}
	]
};

export const tiktokCollectionListAssumed = {
	"_note": "ASSUMED SHAPE. Not recorded live.",
	"statusCode": 0,
	"hasMore": false,
	"cursor": "0",
	"collectionList": [
		{ "collectionId": "7400000000000000001", "name": "Recipes", "total": 2 },
		{ "collectionId": "7400000000000000002", "name": "Empty one", "total": "0" },
		{ "collectionId": "7400000000000000003", "name": "Travel", "total": "5" },
		{ "name": "No id", "total": 3 }
	]
};

export const tiktokCollectionPageAssumed = {
	"_note": "ASSUMED SHAPE. Not recorded live.",
	"statusCode": 0,
	"hasMore": false,
	"cursor": "0",
	"itemList": [
		{
			"id": "7300000000000000001",
			"desc": "How to fold a fitted sheet",
			"author": { "id": "100", "uniqueId": "folder.person" },
			"video": { "duration": 31 }
		}
	]
};

export const tiktokHomeSignedInAssumed =
	'<html><head></head><body><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">' +
	JSON.stringify({
		"__DEFAULT_SCOPE__": {
			"webapp.app-context": {
				"user": { "uid": "6800000000000000001", "secUid": "MS4wLjABAAAAfakeSecUid_0001", "uniqueId": "reader_test" }
			}
		}
	}) +
	'</script></body></html>';

export const tiktokHomeSignedOutAssumed =
	'<html><head></head><body><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">' +
	JSON.stringify({ "__DEFAULT_SCOPE__": { "webapp.app-context": { "language": "en" } } }) +
	'</script></body></html>';
