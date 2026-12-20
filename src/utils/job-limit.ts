// A time limit for one job of a run. Every wait inside a job has its own limit already;
// this one ends a job that still does not get anywhere, so that the next one can start.

export const JOB_LIMIT_MS = 20 * 60_000;
// What a job gets after that to write down where it stopped.
export const JOB_GRACE_MS = 30_000;

/**
 * Runs the job. At the limit `stop` is aborted: what the job waits for fails (stoppable,
 * below), and the job ends the way it does when the network is gone. One that does not
 * even do that is no longer waited for.
 */
export async function runLimited<T>(run: (stop: AbortSignal) => Promise<T>): Promise<T> {
	const stop = new AbortController();
	const tooLong = new Error(`It took longer than ${JOB_LIMIT_MS / 60_000} minutes and was stopped. The next sync goes on from there.`);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const limit = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			stop.abort(tooLong);
			timer = setTimeout(() => reject(tooLong), JOB_GRACE_MS);
		}, JOB_LIMIT_MS);
	});
	try {
		return await Promise.race([run(stop.signal), limit]);
	} finally {
		clearTimeout(timer);
	}
}

function orStopped<T>(start: () => Promise<T>, stop: AbortSignal): Promise<T> {
	if (stop.aborted) return Promise.reject(stop.reason);
	return new Promise<T>((resolve, reject) => {
		const stopped = () => reject(stop.reason);
		stop.addEventListener('abort', stopped, { once: true });
		start().then(resolve, reject).finally(() => stop.removeEventListener('abort', stopped));
	});
}

/** A job's own tools, where every one named in `waits` fails once the job is stopped. Its storage is not one of them. */
export function stoppable<T extends object>(tools: T, waits: ReadonlyArray<keyof T>, stop: AbortSignal): T {
	const out = { ...tools };
	for (const name of waits) {
		const tool = tools[name];
		if (typeof tool === 'function') out[name] = ((...args: unknown[]) => orStopped(() => tool(...args), stop)) as typeof tool;
	}
	return out;
}
