// READ-181 / READ-233: runs only in the top frame of https://lazyreader.app/*.
// Tells the LazyReader web page the clipper is installed, lets it ask the
// clipper to finish waiting items ("Finish now"), and passes along the capture
// token the user hands over by pressing "Connect this browser". No extension id
// is needed; no other site gets anything. Never logs the token.
import { canFinishArticles, IN_SAFARI_APP } from './utils/finish-support';
import { CLIPPER_FINISH_ATTR, CLIPPER_PROTOCOL, CONNECT_RESULT_TYPE, LAZYREADER_ORIGIN as ORIGIN, parseConnectMessage } from './utils/reading-token';

// For the Waiting page: the flag is there now.
const FINISH_READY_TYPE = 'lazyreader:clipper-finish-ready';
const ASK_TRIES = 5;
const ASK_AGAIN_MS = 1000;

if (location.origin === ORIGIN && window.top === window) {
	// In Safari the app holds the sign-in, so there is no browser to connect and no token to take.
	if (!IN_SAFARI_APP) document.documentElement.setAttribute('data-lazyreader-clipper', CLIPPER_PROTOCOL);
	// A second flag for "Finish now": not every build with a clipper can finish a save.
	if (canFinishArticles(chrome.runtime.getManifest())) {
		const canFinish = () => document.documentElement.setAttribute(CLIPPER_FINISH_ATTR, '1');
		if (!IN_SAFARI_APP) canFinish();
		// Safari can allow the clipper on this site and no other. A press would then do nothing, so there is no button.
		// Its background can be slow to start and miss the first question: it is asked again, and the page is told
		// when the answer comes, since it may have looked for the flag already.
		else {
			const ask = (tries: number) => chrome.runtime.sendMessage({ action: 'finishReady' }, (reply) => {
				if (chrome.runtime.lastError || !reply) {
					if (tries > 1) setTimeout(() => ask(tries - 1), ASK_AGAIN_MS);
					return;
				}
				if (!reply.ready) return;
				canFinish();
				window.postMessage({ type: FINISH_READY_TYPE }, ORIGIN);
			});
			ask(ASK_TRIES);
		}
	}
	window.addEventListener('message', (event: MessageEvent) => {
		if (event.origin !== ORIGIN || event.source !== window) return;
		const connectToken = IN_SAFARI_APP ? null : parseConnectMessage(event, window);
		if (connectToken) {
			chrome.runtime.sendMessage({ action: 'connectClipper', token: connectToken }, (result) => {
				void chrome.runtime.lastError;
				window.postMessage({ type: CONNECT_RESULT_TYPE, ok: !!result?.ok }, ORIGIN);
			});
			return;
		}
		if (!event.data || event.data.type !== 'lazyreader:finish-now') return;
		chrome.runtime.sendMessage({ action: 'finishNow' }, (result) => {
			void chrome.runtime.lastError;
			window.postMessage({ type: 'lazyreader:finish-result', result: result ?? null }, ORIGIN);
		});
	});
}
