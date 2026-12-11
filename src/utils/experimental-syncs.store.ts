// READ-385: the store build (webpack --env STORE=1) swaps every experimental sync
// module for this file (NormalModuleReplacementPlugin in webpack.config.js), so the
// Chrome and Edge store zips carry none of the Instagram, YouTube, Medium, Reddit,
// X, Threads, LinkedIn or TikTok sync code, nor the SAPISID cookie reader. Only the
// names the runner and Settings import exist here. The runner never routes to them
// in the store build (SYNC_SERVICES is Substack only); if anything did, it fails loud.
// Substack, the waiting-articles finisher and YouTube captions for waiting saves
// (youtube-transcript.ts) are not replaced.

const absent = (): never => {
	throw new Error('This sync is not part of the store build.');
};

export const runInstagramSync = absent;
export const runYoutubeSync = absent;
export const runMediumSync = absent;
export const runRedditSync = absent;
export const runXSync = absent;
export const runThreadsSync = absent;
export const runLinkedinSync = absent;
export const runTiktokSync = absent;
export const checkPlaylist = absent;
export const applyYoutubeConfig = absent;
export const makeMediumDeps = absent;
export const buildAuthorization = absent;
export const fetchIsAdmin = absent;

export const closeLeftoverMediumWindow = async (): Promise<void> => {};
export const releaseMediumOffscreen = async (): Promise<void> => {};

// Settings helpers: the rows are hidden in the store build and never set up, so these
// only keep the import list satisfied.
export const creditWarning = (): string | null => null;
export const costWarning = (): string | null => null;
export const extractPlaylistId = (): string | null => null;
export const hasSource = (): boolean => false;
export const watchLaterNeverRan = (): boolean => false;
export const IG_FIRST_RUN_POSTS = 0;
export const FIRST_RUN_VIDEOS = 0;
export const MEDIUM_RUN_POSTS = 0;
