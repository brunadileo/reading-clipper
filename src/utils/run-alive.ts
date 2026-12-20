// What a run does all the time it is going, next to its work. Background only.
import browser from './browser-polyfill';
import { BEAT_KEY, BEAT_MS, type Beat } from './sync-schedule';

// The 5 minute check runs beside a sync, so two runs can be going. They share one beat,
// which counts from the first and ends with the last.
let runs = 0;
let timer: ReturnType<typeof setInterval> | undefined;
let firstBeat: Promise<void> | undefined;

/**
 * Keeps the background alive and leaves a sign of life in storage, every 20 seconds.
 *
 * Firefox stops a background that is idle for 30 seconds, and to Firefox a run is idle:
 * requests, pauses and local storage do not count, and the promise a listener gives back
 * buys 30 seconds once. A call to the browser itself does count. Chrome counts it too.
 *
 * Resolves to the function that ends it, once the first sign of life is written.
 */
export async function startBeating(): Promise<() => void> {
	if (++runs === 1) {
		const since = Date.now();
		const beat = async () => {
			try {
				const alive: Beat = { since, at: Date.now() };
				await Promise.all([browser.runtime.getPlatformInfo(), browser.storage.local.set({ [BEAT_KEY]: alive })]);
			} catch { /* the next one is 20 seconds away */ }
		};
		timer = setInterval(() => void beat(), BEAT_MS);
		firstBeat = beat();
	}
	await firstBeat;
	let ended = false;
	return () => {
		if (ended) return;
		ended = true;
		if (--runs === 0) clearInterval(timer);
	};
}
