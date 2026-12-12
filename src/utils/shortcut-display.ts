// Which commands the Shortcuts group lists, how they are labelled, and how a
// shortcut string from the browser is split into keys. The other commands stay
// in the manifest; they are only left out of this list.
export const SHORTCUT_ROWS: Record<string, { label: string; description?: string }> = {
	_execute_action: { label: 'Open the clipper' },
	quick_clip: { label: 'Save this page now', description: 'Saves without opening the clipper.' },
};

export const SHORTCUT_ORDER = ['_execute_action', 'quick_clip'];

/** Chrome on Mac returns glyphs without separators ("⇧⌘O"); elsewhere it returns "Ctrl+Shift+O". */
export function shortcutKeys(shortcut: string | null | undefined): string[] {
	const s = (shortcut ?? '').trim();
	if (!s) return [];
	if (s.includes('+') && s.length > 1) {
		return s.split('+').map(k => k.trim()).filter(Boolean);
	}
	return Array.from(s);
}

/** Where each browser keeps its extension shortcuts; null where an extension page cannot open it. */
const SHORTCUT_PAGES: Record<string, { name: string; url: string }> = {
	chrome: { name: 'Chrome', url: 'chrome://extensions/shortcuts' },
	brave: { name: 'Brave', url: 'brave://extensions/shortcuts' },
	edge: { name: 'Edge', url: 'edge://extensions/shortcuts' },
};

export function shortcutsChange(browserName: string): { button: string; hint: string; url: string } | null {
	const page = SHORTCUT_PAGES[browserName];
	if (!page) return null;
	return { button: `Change in ${page.name}`, hint: `Opens ${page.url}, where ${page.name} keeps every extension's keys.`, url: page.url };
}

/** Phones have no keyboard shortcuts to change: the section and its menu entry go. */
export function hideShortcutsOnMobile(browserName: string, doc: Document = document): boolean {
	if (browserName !== 'firefox-mobile' && browserName !== 'mobile-safari') return false;
	doc.querySelectorAll<HTMLElement>('#sidebar li[data-section="shortcuts"], #shortcuts-section')
		.forEach((el) => el.style.setProperty('display', 'none'));
	return true;
}
