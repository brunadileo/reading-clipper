/** Rejects with "<what> timed out" when `p` has not settled after `ms`. The work itself is not stopped. */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	return Promise.race([
		p,
		new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms); }),
	]).finally(() => clearTimeout(timer));
}
