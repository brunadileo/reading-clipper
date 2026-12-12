import { describe, it, expect } from 'vitest';
import { boxIsPart, changeBox, clipBoxFill, fillIsPart, setClipBoxFill } from './clip-part';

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

describe('the interpreter fills the box (READ-600)', () => {
	const answer = (box: { value: string }) => changeBox(() => box.value, () => { box.value = box.value.replace('{{"sum up"}}', 'A short answer'); });
	it('its answers are not a part', () => {
		const box = { value: '{{"sum up"}}\n\nThe page.' };
		setClipBoxFill({ text: box.value, part: false });
		answer(box);
		expect(box.value).toContain('A short answer');
		expect(boxIsPart(box.value, clipBoxFill())).toBe(false);
		expect(clipBoxFill()?.answered).toBe(true);
		box.value = 'A short answer';
		expect(boxIsPart(box.value, clipBoxFill())).toBe(true);
	});
	it('an edit made before the answers is still a part, and so is a selection', () => {
		const box = { value: '{{"sum up"}}\n\nThe page.' };
		setClipBoxFill({ text: box.value, part: false });
		box.value = '{{"sum up"}}';
		answer(box);
		expect(boxIsPart(box.value, clipBoxFill())).toBe(true);
		const picked = { value: '{{"sum up"}}\n\nPicked.' };
		setClipBoxFill({ text: picked.value, part: true });
		answer(picked);
		expect(boxIsPart(picked.value, clipBoxFill())).toBe(true);
	});
	it('a box with no prompt in it is not marked', () => {
		const box = { value: 'The page.' };
		setClipBoxFill({ text: box.value, part: false });
		answer(box);
		expect(clipBoxFill()?.answered).toBeUndefined();
	});
});
