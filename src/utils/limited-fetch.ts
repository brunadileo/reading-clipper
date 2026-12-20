// Requests of the background runs. A browser puts no end to a request that gets no
// answer, and a run that waits for one holds every other run back.

export const REQUEST_LIMIT_MS = 60_000;

const hostOf = (input: unknown): string => {
	try { return new URL(String(input)).hostname; } catch { return 'The site'; }
};

async function limited(input: RequestInfo | URL, init: RequestInit | undefined, read: (res: Response) => Promise<Response>): Promise<Response> {
	const limit = AbortSignal.timeout(REQUEST_LIMIT_MS);
	const signal = init?.signal ? AbortSignal.any([init.signal, limit]) : limit;
	try {
		return await read(await fetch(input, { ...init, signal }));
	} catch (e) {
		throw limit.aborted ? new Error(`${hostOf(input)} did not answer in time`) : e;
	}
}

/** fetch that gives up after a minute. The limit also ends the reading of the answer, whoever does that later. */
export const limitedFetch: typeof fetch = (input, init) => limited(input, init, async (res) => res);

/**
 * The same, with the whole answer in hand before anyone looks at it. For callers that take
 * an answer they cannot read for a sign-in page: one that stopped halfway must not reach them.
 */
export const limitedFetchText: typeof fetch = (input, init) => limited(input, init, async (res) => {
	const text = await res.text();
	return Object.assign(res, { text: async () => text, json: async () => JSON.parse(text) });
});
