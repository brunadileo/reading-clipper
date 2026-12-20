// Can this build finish waiting saves on its own? This file holds the one answer;
// the background, the Settings page and the relay on lazyreader.app all ask here.
//
// Finishing a save means reading a fetched page's HTML, which needs a DOM the
// background can reach. Chrome and Edge run the background as a service worker
// without one and read the page in an offscreen document. Firefox runs it as a
// page, which has its own. The manifest says which of the two a build has, and it
// reads the same from every context. Looking for DOMParser instead would say yes
// in any Settings page or content script, whatever the background can do.
//
// Safari on the Mac has no DOM in the background either. There the opened page turns
// itself into text, so a timer is all a build needs. The iPhone and iPad get the same
// files with a manifest that has none: they save the open page only.
//
// No imports on purpose: the relay content script bundles this file.

declare const SAFARI_APP: boolean;

/** The same as IS_SAFARI_APP in safari-app.ts, for the relay, which needs nothing else from there. */
export const IN_SAFARI_APP: boolean = typeof SAFARI_APP !== 'undefined' && SAFARI_APP === true;

interface FinishManifest {
	permissions?: string[];
	background?: { scripts?: string[] } | { service_worker?: string };
}

const hasBackgroundPage = (manifest: FinishManifest | undefined): boolean => {
	const background = manifest?.background;
	return !!background && 'scripts' in background && !!background.scripts?.length;
};

/** Pure: what the manifest of a build says. */
export const canFinishArticles = (manifest: FinishManifest | undefined): boolean =>
	IN_SAFARI_APP ? !!manifest?.permissions?.includes('alarms') : !!manifest?.permissions?.includes('offscreen') || hasBackgroundPage(manifest);

/** The same answer for the running build, in the background and in the Settings page. */
export function finishSupported(): boolean {
	const api = (globalThis as any).chrome;
	try {
		const manifest = api?.runtime?.getManifest?.();
		if (!canFinishArticles(manifest)) return false;
		// Some browsers install the Chrome package without having the offscreen API.
		return IN_SAFARI_APP || hasBackgroundPage(manifest) || !!api.offscreen;
	} catch {
		return false;
	}
}
