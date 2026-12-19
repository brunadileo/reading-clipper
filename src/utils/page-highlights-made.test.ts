// @vitest-environment jsdom
// READ-633: marks made with the highlighter, then read for a save.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { clearHighlights, getHighlightRecords, handleTextSelection } from './highlighter';
import { pageHighlights } from './page-highlights';

function select(from: number, to: number) {
	const at = (offset: number): [Node, number] => {
		const walker = document.createTreeWalker(document.querySelector('p')!, NodeFilter.SHOW_TEXT);
		let node = walker.nextNode() as Text;
		while (offset > node.length) {
			offset -= node.length;
			node = walker.nextNode() as Text;
		}
		return [node, offset];
	};
	const range = document.createRange();
	range.setStart(...at(from));
	range.setEnd(...at(to));
	const selection = window.getSelection()!;
	selection.removeAllRanges();
	selection.addRange(range);
	handleTextSelection(selection);
}
const sent = () => pageHighlights(getHighlightRecords(), '').map((h) => h.quote);

// jsdom has no CSS object; the marks are not drawn here.
(globalThis as any).CSS ??= {};

beforeEach(() => clearHighlights());
// The highlighter watches the page: let it finish before jsdom goes away.
afterAll(async () => {
	document.body.innerHTML = '';
	await new Promise((r) => setTimeout(r, 200));
});

describe('marks made on the page (READ-633)', () => {
	it('words that look like a tag are kept', () => {
		document.body.innerHTML = '<p>Use the &lt;div&gt; tag when nothing else fits.</p>';
		select(0, 22);
		expect(sent()).toEqual(['Use the <div> tag when']);
	});
	it('two overlapping marks become one, still without the footnote mark or the lost words', () => {
		document.body.innerHTML = '<p>The &lt;city&gt; was founded.<sup><a href="#cite_note-1">[1]</a></sup> It grew quickly after that.</p>';
		select(0, 30);
		select(19, 42);
		expect(sent()).toEqual(['The <city> was founded. It grew quickly']);
	});
});
