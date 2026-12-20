import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import browser from './browser-polyfill';
import { startBeating } from './run-alive';
import { BEAT_KEY, BEAT_MS } from './sync-schedule';

describe('startBeating', () => {
	const api = browser as any;
	const set = api.storage.local.set;
	const saved: any[] = [];
	beforeEach(() => {
		vi.useFakeTimers({ now: 1_000_000 });
		saved.length = 0;
		api.runtime.getPlatformInfo = vi.fn(async () => ({}));
		api.storage.local.set = async (values: any) => { saved.push(values[BEAT_KEY]); };
	});
	afterEach(() => { vi.useRealTimers(); delete api.runtime.getPlatformInfo; api.storage.local.set = set; });

	it('calls the browser and leaves a sign of life at once, then more often than every 30 seconds, until it is ended', async () => {
		expect(BEAT_MS).toBeLessThan(30_000);
		const stop = await startBeating();
		expect(saved).toEqual([{ since: 1_000_000, at: 1_000_000 }]);
		await vi.advanceTimersByTimeAsync(3 * BEAT_MS);
		expect(saved).toHaveLength(4);
		expect(saved[3]).toEqual({ since: 1_000_000, at: 1_000_000 + 3 * BEAT_MS });
		expect(api.runtime.getPlatformInfo).toHaveBeenCalledTimes(4);
		stop();
		await vi.advanceTimersByTimeAsync(10 * BEAT_MS);
		expect(saved).toHaveLength(4);
	});
	it('two runs at once share one beat, which counts from the first and ends with the last', async () => {
		const sync = await startBeating();
		await vi.advanceTimersByTimeAsync(BEAT_MS);
		const check = await startBeating();
		expect(saved).toHaveLength(2);
		sync();
		// Ended twice by mistake: the other run still keeps its beat.
		sync();
		await vi.advanceTimersByTimeAsync(BEAT_MS);
		expect(saved.map((b) => b.since)).toEqual([1_000_000, 1_000_000, 1_000_000]);
		check();
		await vi.advanceTimersByTimeAsync(5 * BEAT_MS);
		expect(saved).toHaveLength(3);
		(await startBeating())();
		expect(saved[3].since).toBe(1_000_000 + 7 * BEAT_MS);
	});
	it('goes on when one call fails', async () => {
		api.runtime.getPlatformInfo.mockRejectedValueOnce(new Error('no'));
		const stop = await startBeating();
		await vi.advanceTimersByTimeAsync(BEAT_MS);
		expect(api.runtime.getPlatformInfo).toHaveBeenCalledTimes(2);
		stop();
	});
});
