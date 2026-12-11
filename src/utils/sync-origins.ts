// READ-385: the sites each sync asks the browser for, and the extra permissions it needs
// (optional_host_permissions). Its own module so the store build swaps it for a stub
// that lists Substack only (sync-origins.store.ts): the store zips carry no site list
// and no cookies request for the experimental syncs.
import type { SyncService } from './sync-core';

export const ORIGINS: Record<SyncService, string[]> = {
	substack: ['https://substack.com/*', 'https://*.substack.com/*'],
	instagram: ['https://www.instagram.com/*', 'https://i.instagram.com/*'],
	youtube: ['https://www.youtube.com/*'],
	medium: ['https://medium.com/*', 'https://*.medium.com/*'],
	// READ-581. X also needs its script host, where the page's own call ids are read.
	reddit: ['https://www.reddit.com/*'],
	x: ['https://x.com/*', 'https://abs.twimg.com/*'],
	// The static host serves the page's scripts, where the paging query's id is read (no cookies go there).
	threads: ['https://www.threads.com/*', 'https://static.cdninstagram.com/*'],
	linkedin: ['https://www.linkedin.com/*'],
	tiktok: ['https://www.tiktok.com/*'],
};

// YouTube also needs the optional `cookies` permission (for the SAPISIDHASH header
// of the paging call). It is asked in the same prompt as the site access.
// READ-581: X and LinkedIn need it too, for the csrf value their own pages send (ct0, JSESSIONID).
export const PERMISSIONS: Partial<Record<SyncService, string[]>> = { youtube: ['cookies'], x: ['cookies'], linkedin: ['cookies'] };
