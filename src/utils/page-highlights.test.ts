// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { pageHighlights } from './page-highlights';
import type { AnyHighlightData } from './highlighter';

const mark = (content: string, over: Partial<AnyHighlightData> = {}) =>
	({ type: 'text', id: '1700000000000', xpath: '', content, startOffset: 0, endOffset: 0, ...over }) as AnyHighlightData;

describe('pageHighlights (READ-633)', () => {
	it('each marked paragraph is one highlight', () => {
		expect(pageHighlights([mark('<p>One</p>'), mark('<p>Two</p>'), mark('<p>Three</p>')], ''))
			.toEqual([{ quote: 'One' }, { quote: 'Two' }, { quote: 'Three' }]);
	});
	it('a selection over blocks stays one highlight, with its notes', () => {
		expect(pageHighlights([mark('<p>One</p>', { groupId: 'g', notes: ['a'] }), mark('<p>Two</p>', { groupId: 'g', notes: ['b'] })], ''))
			.toEqual([{ quote: 'One Two', note: 'a\n\nb' }]);
	});
	it('the text selected at save time is a highlight, once', () => {
		expect(pageHighlights([], '<p>Picked words</p>')).toEqual([{ quote: 'Picked words' }]);
		expect(pageHighlights([mark('<p>Picked words</p>')], '<p>Picked  words</p>')).toEqual([{ quote: 'Picked words' }]);
	});
	it('nothing marked, nothing sent', () => {
		expect(pageHighlights([], '')).toEqual([]);
		expect(pageHighlights([mark('<p> </p>')], '  ')).toEqual([]);
	});
});
