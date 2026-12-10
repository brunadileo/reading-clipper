// Synthetic, mirrors the structure probed live on 2026-12-10. No real names or content.
export const linkedinSaved = {
	"_note": "Structure PROBED LIVE 2026-12-10 (data.searchDashClustersByAll with paging, metadata.paginationToken, elements[].items[].item.entityResult and its keys). Values are invented. ASSUMED, not seen live: ugcPost and share urns in trackingUrn, items without summary, and what a last page looks like.",
	"data": {
		"searchDashClustersByAll": {
			"paging": { "start": 0, "count": 3, "total": 120 },
			"metadata": { "totalResultCount": 120, "paginationToken": "tok-abc_123=" },
			"elements": [
				{
					"items": [
						{
							"item": {
								"entityResult": {
									"trackingUrn": "urn:li:activity:7000000000000000001",
									"navigationUrl": "https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000001?updateEntityUrn=x",
									"title": { "text": "Ada Example" },
									"primarySubtitle": { "text": "Engineer at Example Co" },
									"secondarySubtitle": { "text": "2w •" },
									"summary": { "text": "First line of the post\nSecond line with more detail." },
									"actorNavigationUrl": "https://www.linkedin.com/in/ada-example?miniProfileUrn=y",
									"entityEmbeddedObject": { "showPlayButton": false },
									"template": "CONTENT_A"
								}
							}
						},
						{
							"item": {
								"entityResult": {
									"trackingUrn": "urn:li:activity:7000000000000000002",
									"navigationUrl": "https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000002",
									"title": { "text": "Ben Sample" },
									"primarySubtitle": { "text": "Founder" },
									"secondarySubtitle": { "text": "1mo •" },
									"actorNavigationUrl": "https://www.linkedin.com/in/ben-sample",
									"entityEmbeddedObject": { "showPlayButton": true },
									"template": "CONTENT_A"
								}
							}
						},
						{
							"item": {
								"entityResult": {
									"trackingUrn": "urn:li:ugcPost:7000000000000000003",
									"navigationUrl": "https://www.linkedin.com/feed/update/urn:li:ugcPost:7000000000000000003",
									"title": { "text": "Cy Placeholder" },
									"primarySubtitle": { "text": "" },
									"summary": { "text": "A post under another kind of urn." },
									"template": "CONTENT_A"
								}
							}
						}
					]
				}
			]
		}
	}
};
