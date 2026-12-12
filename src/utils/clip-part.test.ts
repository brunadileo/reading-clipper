import { describe, it, expect } from 'vitest';
import { boxIsPart, fillIsPart } from './clip-part';

const off = { highlighterEnabled: false, highlightBehavior: 'replace-content' };
const on = { highlighterEnabled: true, highlightBehavior: 'replace-content' };

describe('a part on purpose (READ-600)', () => {
	it('a selection is a part', () => {
		expect(fillIsPart({ '{{selection}}': 'some words' }, off)).toBe(true);
		expect(fillIsPart({ '{{selection}}': ' ' }, off)).toBe(false);
		expect(fillIsPart({}, off)).toBe(false);
	});
	it('highlights are a part only when they take the place of the page', () => {
		const v = { '{{highlights}}': '[{"text":"a"}]' };
		expect(fillIsPart(v, on)).toBe(true);
		expect(fillIsPart(v, off)).toBe(false);
		expect(fillIsPart(v, { highlighterEnabled: true, highlightBehavior: 'highlight-inline' })).toBe(false);
		expect(fillIsPart({ '{{highlights}}': '' }, on)).toBe(false);
	});
	it('text the reader cut or edited is a part; untouched text is not', () => {
		const fill = { text: 'one two three', part: false };
		expect(boxIsPart('one two', fill)).toBe(true);
		expect(boxIsPart('one two four', fill)).toBe(true);
		expect(boxIsPart('one two three\n', fill)).toBe(false);
	});
	it('a filled part stays one', () => {
		expect(boxIsPart('picked', { text: 'picked', part: true })).toBe(true);
	});
	it('an empty box, or one never filled, is not a part', () => {
		expect(boxIsPart('  ', { text: 'one', part: true })).toBe(false);
		expect(boxIsPart('one', null)).toBe(false);
	});
});
