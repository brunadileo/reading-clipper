import { describe, expect, it } from 'vitest';
import { stoppable } from './job-limit';

describe('the tools of a job that is stopped', () => {
	it('one it is waiting for fails at once, and the next is not even started', async () => {
		const stop = new AbortController();
		const started: string[] = [];
		const tools = stoppable({
			ask: (name: string) => { started.push(name); return new Promise<string>(() => {}); },
			save: async () => 'saved',
		}, ['ask'], stop.signal);
		const waiting = tools.ask('first');
		stop.abort(new Error('time is up'));
		await expect(waiting).rejects.toThrow('time is up');
		await expect(tools.ask('second')).rejects.toThrow('time is up');
		expect(started).toEqual(['first']);
		// It can still write down where it stopped.
		expect(await tools.save()).toBe('saved');
	});
	it('until then they answer and fail as they are', async () => {
		const tools = stoppable({ ok: async (n: number) => n + 1, broken: async () => { throw new Error('offline'); } }, ['ok', 'broken'], new AbortController().signal);
		expect(await tools.ok(1)).toBe(2);
		await expect(tools.broken()).rejects.toThrow('offline');
	});
});
