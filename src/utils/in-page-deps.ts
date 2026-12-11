// READ-581 / READ-385: what only the experimental syncs need from the browser: one
// cookie of a site, and a request sent from inside a page of the site itself.
// Its own module so the store build swaps it for a stub that returns none of it
// (experimental-syncs.store.ts), and the store zip carries neither helper.
import type { SyncDeps } from './sync-core';
import { closePageFetchTab, pageFetch, pageRead } from './page-fetch';

/**
 * One cookie of a site, for the csrf header X and LinkedIn ask for.
 * Needs the optional `cookies` permission; without it chrome.cookies is absent
 * and the sync reports "sign in". The value is handed to the sync only, which
 * sends it back to the same site.
 */
/** chrome.cookies, or undefined without the optional `cookies` permission. */
export const cookiesApi = (): any => (typeof chrome !== 'undefined' ? (chrome as any).cookies : undefined);

async function readCookie(url: string, name: string): Promise<string | null> {
	const api = cookiesApi();
	if (!api?.get) return null;
	try {
		const found = await api.get({ url, name });
		return typeof found?.value === 'string' && found.value ? found.value : null;
	} catch {
		return null;
	}
}

export const inPageDeps = (): Pick<SyncDeps, 'cookie' | 'pageFetch' | 'pageRead'> => ({ cookie: readCookie, pageFetch, pageRead });

/** A background tab opened for a request sent from the site's own page (Threads). */
export const closeInPageTab = closePageFetchTab;
