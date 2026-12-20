import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { limitedFetch, limitedFetchText } from './limited-fetch';

const URL_ = 'https://news.example.com/story';

describe('a request that gets no answer', () => {
	// The limit itself, without the wait.
	let limit: AbortController;
	beforeEach(() => { limit = new AbortController(); vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => limit.signal); });
	afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
	const untilAborted = (signal?: AbortSignal | null) => new Promise<never>((_, reject) => { signal!.addEventListener('abort', () => reject(signal!.reason)); });

	it('is given up, and names the site', async () => {
		vi.stubGlobal('fetch', (_url: string, init: RequestInit) => untilAborted(init.signal));
		const asked = limitedFetch(URL_);
		limit.abort();
		await expect(asked).rejects.toThrow('news.example.com did not answer in time');
	});
	it('one that stops halfway through its answer does not pass for an answer', async () => {
		vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => ({ ok: true, status: 200, text: () => untilAborted(init.signal) }));
		const asked = limitedFetchText(URL_);
		await Promise.resolve();
		limit.abort();
		await expect(asked).rejects.toThrow('did not answer in time');
	});
	it('a shorter limit of the caller still counts, and keeps its own words', async () => {
		vi.stubGlobal('fetch', (_url: string, init: RequestInit) => untilAborted(init.signal));
		const own = new AbortController();
		const asked = limitedFetch(URL_, { signal: own.signal });
		own.abort(new Error('no longer needed'));
		await expect(asked).rejects.toThrow('no longer needed');
	});
	it('an answer comes through as it is', async () => {
		vi.stubGlobal('fetch', async () => new Response('{"a":1}', { status: 201 }));
		const res = await limitedFetchText(URL_);
		expect([res.status, await res.text(), await res.json()]).toEqual([201, '{"a":1}', { a: 1 }]);
	});
});
