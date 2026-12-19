import { describe, it, expect } from 'vitest';
import { boxIsPart, changeBox, clipBoxFill, setClipBoxFill } from './clip-part';

describe('a part on purpose (READ-600)', () => {
	it('text the reader cut or edited is a part; untouched text is not', () => {
		const fill = { text: 'one two three' };
		expect(boxIsPart('one two', fill)).toBe(true);
		expect(boxIsPart('one two four', fill)).toBe(true);
		expect(boxIsPart('one two three\n', fill)).toBe(false);
	});
	it('an empty box, or one never filled, is not a part', () => {
		expect(boxIsPart('  ', { text: 'one' })).toBe(false);
		expect(boxIsPart('one', null)).toBe(false);
	});
});

describe('the interpreter fills the box (READ-600)', () => {
	const answer = (box: { value: string }) => changeBox(() => box.value, () => { box.value = box.value.replace('{{"sum up"}}', 'A short answer'); });
	it('its answers are not a part', () => {
		const box = { value: '{{"sum up"}}\n\nThe page.' };
		setClipBoxFill({ text: box.value });
		answer(box);
		expect(box.value).toContain('A short answer');
		expect(boxIsPart(box.value, clipBoxFill())).toBe(false);
		expect(clipBoxFill()?.answered).toBe(true);
		box.value = 'A short answer';
		expect(boxIsPart(box.value, clipBoxFill())).toBe(true);
	});
	it('an edit made before the answers is still a part', () => {
		const box = { value: '{{"sum up"}}\n\nThe page.' };
		setClipBoxFill({ text: box.value });
		box.value = '{{"sum up"}}';
		answer(box);
		expect(boxIsPart(box.value, clipBoxFill())).toBe(true);
	});
	it('a box with no prompt in it is not marked', () => {
		const box = { value: 'The page.' };
		setClipBoxFill({ text: box.value });
		answer(box);
		expect(clipBoxFill()?.answered).toBeUndefined();
	});
});
