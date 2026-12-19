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
	it('a mark and the same words selected are one, when their blocks differ in size', () => {
		const marked = mark('<p>quoted words</p>', { textQuote: { prefix: 'First quoted paragraph.Second ', suffix: '' } });
		expect(pageHighlights([marked], '<p>quoted words</p>', { prefix: 'Second ', suffix: '' })).toHaveLength(1);
		const atStart = mark('<p>quoted words</p>', { textQuote: { prefix: 'First quoted paragraph.', suffix: ' tail' } });
		expect(pageHighlights([atStart], '<p>quoted words</p>', { prefix: '', suffix: ' tail' })).toHaveLength(1);
	});
	it('the same words marked in one place and selected in another are two', () => {
		const first = mark('<p>Read the docs.</p>', { textQuote: { prefix: '', suffix: ' Read the docs.' } });
		expect(pageHighlights([first], '<p>Read the docs.</p>', { prefix: 'Read the docs. ', suffix: '' })).toHaveLength(2);
	});
});
