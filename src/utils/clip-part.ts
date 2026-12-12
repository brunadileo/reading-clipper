// READ-600: did the reader choose a part of the page? Then the server keeps the text as it is and never puts its own
// read of the page in its place.

/** What the clip box was last filled with, and whether that was already a part of the page. */
export interface BoxFill {
	text: string;
	part: boolean;
	// The interpreter put its answers in the box. Not a part, but a fresh fill of the template would lose them.
	answered?: boolean;
}

let fill: BoxFill | null = null;
export const clipBoxFill = (): BoxFill | null => fill;
export const setClipBoxFill = (next: BoxFill | null): void => { fill = next; };

/** Runs a change the clipper itself makes to the box (the interpreter's answers). Such a change is not the reader's
 * edit; an edit the reader made before it still counts as one. */
export function changeBox(read: () => string, change: () => void): void {
	const before = fill;
	const untouched = !!before && read().trim() === before.text.trim();
	change();
	if (before && untouched && read() !== before.text) fill = { ...before, text: read(), answered: true };
}

/** Pure: the fill holds only a part when the reader had text selected, or when highlights take the page's place. */
export function fillIsPart(
	variables: Record<string, string>,
	settings: { highlighterEnabled: boolean; highlightBehavior: string }
): boolean {
	if ((variables['{{selection}}'] ?? '').trim()) return true;
	return settings.highlighterEnabled && settings.highlightBehavior === 'replace-content' && !!variables['{{highlights}}'];
}

/** Pure: the box holds a part, or text the reader changed after it was filled. An empty box is not a part: the server
 * then reads the whole page. */
export function boxIsPart(box: string, fill: BoxFill | null): boolean {
	if (!fill || !box.trim()) return false;
	return fill.part || box.trim() !== fill.text.trim();
}
