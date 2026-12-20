// READ-383: the Safari build ships inside the Lazy Reader app (lazyreader repo, mobile/ios/App/SafariExtension).
// It has no sign-in and no request code of its own: the background worker hands the page to the app's extension
// handler (SafariWebExtensionHandler.swift), which saves it with the share sheet's code (ShareCore.swift) and the
// token the app stored at sign-in. The token never reaches JavaScript. Tests and the other builds see false.
import type { ReadingCaptureBody, ReadingSendResult } from './reading-sender';
import { isTransientSend } from './sync-core';
import type { AskServer } from './waiting-api';

declare const SAFARI_APP: boolean;

export const IS_SAFARI_APP: boolean = typeof SAFARI_APP !== 'undefined' && SAFARI_APP === true;

/** The app's own URL scheme (CFBundleURLSchemes in mobile/ios/App/App/Info.plist). */
export const APP_OPEN_URL = 'com.base6aa92d137cffc999b31367fb.app://open';

export type NativeSend = (message: Record<string, unknown>) => Promise<unknown>;

/** Saves through the app. 401 means nobody is signed in to the app, or the server turned its token away. */
export async function captureThroughApp(body: ReadingCaptureBody, send: NativeSend): Promise<ReadingSendResult> {
	const message = {
		type: 'save',
		url: body.url,
		title: body.title,
		siteName: body.site_name,
		...(body.text ? { text: body.text } : {}),
		...(body.note ? { note: body.note } : {}),
		// READ-600: an app from before it ignores both.
		...(body.text_part ? { textPart: true } : {}),
		// READ-633
		...(body.highlights ? { highlights: body.highlights } : {}),
	};
	try {
		// READ-600: the page HTML can be large. Safari does not say how big a message to the app may be, and a server that
		// stops on the page answers 5xx, so both go again without it: the save matters more than its original. The app
		// gives a server error no status; a link it refuses (400) or a missing sign-in (401) has one.
		let reply: ReadingSendResult | undefined | null;
		if (body.html) {
			reply = await send({ ...message, html: body.html, htmlCleaned: body.html_cleaned }).catch(() => undefined) as ReadingSendResult | undefined | null;
			if (!reply || typeof reply.ok !== 'boolean' || isTransientSend(reply)) reply = await send(message) as ReadingSendResult | undefined | null;
		} else {
			reply = await send(message) as ReadingSendResult | undefined | null;
		}
		if (!reply || typeof reply.ok !== 'boolean') return { ok: false, error: 'The Lazy Reader app did not answer' };
		return reply;
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** Whether the app holds a token. Throws when the app does not answer, so the caller can say nothing. */
export async function appConnected(send: NativeSend): Promise<boolean> {
	const reply = await send({ type: 'status' }) as { connected?: unknown } | undefined | null;
	if (typeof reply?.connected !== 'boolean') throw new Error('The Lazy Reader app did not answer');
	return reply.connected;
}

// The calls about waiting saves the app makes for the extension, and what each is called in a message.
const APP_CALLS: Partial<Record<Parameters<AskServer>[0], string>> = { listWaiting: 'waiting', provideText: 'provide' };

/** The waiting list and the texts for it, asked of the server by the app. Never throws. */
export const askThroughApp = (send: NativeSend): AskServer => async (name, body) => {
	const type = APP_CALLS[name];
	if (!type) return { ok: false, status: 400, error: `The Lazy Reader app has no ${name}` };
	try {
		const reply = await send({ type, body }) as { ok?: unknown; status?: number; data?: unknown; error?: string } | undefined | null;
		if (typeof reply?.ok !== 'boolean') return { ok: false, error: 'The Lazy Reader app did not answer' };
		return { ok: reply.ok, status: reply.status, json: reply.data, error: reply.error };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
};
