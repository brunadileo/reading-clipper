// @vitest-environment jsdom
// READ-602: the Settings page of every build. settings.html and the manifest are
// the ones webpack.config.js ships for that build (Edge gets the store build).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { hideShortcutsOnMobile, shortcutsChange } from '../utils/shortcut-display';
import { canFinishArticles } from '../utils/finish-support';

const h = vi.hoisted(() => ({ manifest: {} as any }));
vi.mock('../utils/browser-polyfill', () => ({
	default: {
		permissions: { request: vi.fn(async () => true), contains: vi.fn(async () => false) },
		runtime: { getManifest: () => h.manifest, sendMessage: vi.fn(async () => ({ ok: true })) },
		storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) }, sync: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) }, onChanged: { addListener: vi.fn() } },
		tabs: { create: vi.fn() },
	},
}));

const root = resolve(__dirname, '../..');
const config = createRequire(__filename)(resolve(root, 'webpack.config.js'));
const BUILDS = { chrome: { BROWSER: 'chrome' }, store: { BROWSER: 'chrome', STORE: '1' }, firefox: { BROWSER: 'firefox' }, firefoxStore: { BROWSER: 'firefox', STORE: '1' }, safari: { BROWSER: 'safari' } };

function shipped(env: Record<string, string>) {
	const [main] = config(env, { mode: 'production' });
	const patterns = main.plugins.flatMap((p: any) => p.patterns ?? []);
	const read = (from: string) => readFileSync(resolve(root, from), 'utf8');
	const manifest = JSON.parse(read(patterns.find((p: any) => p.to === 'manifest.json').from));
	const page = patterns.find((p: any) => p.to === 'settings.html');
	const html: string | null = page ? String(page.transform ? page.transform(Buffer.from(read(page.from))) : read(page.from)) : null;
	return { manifest, html };
}

/** The Settings page as that build shows it once the Sync section is set up. */
async function open(build: keyof typeof BUILDS) {
	const { manifest, html } = shipped(BUILDS[build]);
	h.manifest = manifest;
	document.body.innerHTML = new DOMParser().parseFromString(html!, 'text/html').body.innerHTML;
	const offscreen = manifest.permissions.includes('offscreen');
	vi.stubGlobal('chrome', { runtime: { getManifest: () => manifest }, ...(offscreen ? { offscreen: {} } : {}) });
	vi.stubGlobal('STORE_BUILD', 'STORE' in BUILDS[build]);
	vi.resetModules();
	(await import('./sync-settings')).initializeSyncSettings();
	(await import('./finish-settings')).initializeFinishSettings();
	(await import('./connection-settings')).initializeConnectionSettings();
	await new Promise((r) => setTimeout(r, 0));
}

const rows = () => Array.from(document.querySelectorAll<HTMLElement>('.sync-service'))
	.filter((r) => r.style.display !== 'none' && r.querySelector('.lr-num'))
	.map((r) => `${r.querySelector('.lr-num')!.textContent} ${r.dataset.service}`);
const numbered = (names: string[]) => names.map((n, i) => `${i + 1} ${n}`);

afterEach(() => vi.unstubAllGlobals());

describe('row numbers per build', () => {
	const expected = {
		chrome: ['substack', 'instagram', 'medium', 'finish', 'youtube', 'reddit', 'x', 'threads', 'linkedin', 'tiktok'],
		store: ['substack', 'finish'],
		firefox: ['substack', 'instagram', 'finish', 'youtube', 'reddit', 'x', 'threads', 'linkedin', 'tiktok'],
		firefoxStore: ['substack', 'finish'],
	} as const;
	for (const [build, names] of Object.entries(expected)) {
		it(`${build}: shown rows are numbered 1 to ${names.length}`, async () => {
			await open(build as keyof typeof BUILDS);
			expect(rows()).toEqual(numbered([...names]));
		});
	}
	it('safari ships no Settings page, so it has no rows to number', () => {
		expect(shipped(BUILDS.safari).html).toBeNull();
	});
});

describe('wording per browser', () => {
	for (const build of ['chrome', 'store', 'firefox', 'firefoxStore'] as const) {
		it(`${build}: the Settings page names no browser`, async () => {
			await open(build);
			expect(document.body.textContent).not.toMatch(/Chrome|Firefox|Safari|\bEdge\b/);
			expect(document.getElementById('sync-frequency-hint')!.textContent).toContain('this browser');
		});
	}
	it('no manifest description names a browser', () => {
		for (const env of Object.values(BUILDS)) expect(shipped(env).manifest.description).not.toMatch(/Chrome|Firefox|Safari|\bEdge\b/);
	});
	it('the shortcuts button names the browser it runs in', () => {
		expect(shortcutsChange('chrome')!.button).toBe('Change in Chrome');
		expect(shortcutsChange('edge')!.button).toBe('Change in Edge');
		expect(shortcutsChange('brave')!.button).toBe('Change in Brave');
		for (const other of ['firefox', 'safari', 'orion', 'other']) expect(shortcutsChange(other)).toBeNull();
	});
});

describe('token field', () => {
	beforeEach(() => open('firefox'));
	it('is not a password field, so no browser offers to save it', () => {
		expect(document.querySelector('input[type="password"]')).toBeNull();
		expect((document.getElementById('reading-token-input') as HTMLInputElement).type).toBe('text');
	});
	it('stays masked until the eye is pressed', () => {
		const input = document.getElementById('reading-token-input')!;
		const eye = document.getElementById('reading-token-eye')!;
		expect(input.className).toContain('lr-secret');
		expect(input.classList.contains('is-shown')).toBe(false);
		eye.click();
		expect(input.classList.contains('is-shown')).toBe(true);
		eye.click();
		expect(input.classList.contains('is-shown')).toBe(false);
	});
});

describe('Firefox manifest has what the Sync rows ask for', () => {
	it('declares alarms for the schedule and cookies for YouTube, X and LinkedIn', async () => {
		const { manifest } = shipped(BUILDS.firefox);
		const { PERMISSIONS } = await import('../utils/sync-origins');
		expect(manifest.permissions).toContain('alarms');
		for (const wanted of Object.values(PERMISSIONS).flat()) expect(manifest.optional_permissions).toContain(wanted);
	});
});

describe('what each build tells lazyreader.app and Firefox', () => {
	it('a build whose background can reach a DOM says it can finish articles', () => {
		const can = Object.fromEntries(Object.entries(BUILDS).map(([build, env]) => [build, canFinishArticles(shipped(env).manifest)]));
		expect(can).toEqual({ chrome: true, store: true, firefox: true, firefoxStore: true, safari: false });
	});
	it('Firefox declares the data it sends, on versions that show the consent screen', () => {
		const declared = ['websiteContent', 'browsingActivity', 'authenticationInfo'];
		const { gecko, gecko_android } = shipped(BUILDS.firefox).manifest.browser_specific_settings;
		for (const g of [gecko, gecko_android]) expect(g.data_collection_permissions.required).toEqual(declared);
		expect([gecko.strict_min_version, gecko_android.strict_min_version]).toEqual(['140.0', '142.0']);
		// Firefox Add-ons gets desktop only: the build has not been tried on Android.
		const store = shipped(BUILDS.firefoxStore).manifest.browser_specific_settings;
		expect(Object.keys(store)).toEqual(['gecko']);
		expect(store.gecko.data_collection_permissions.required).toEqual(declared);
		expect(store.gecko.strict_min_version).toBe('140.0');
	});
	it('every name fits the 45 characters Firefox Add-ons and Edge Add-ons allow', () => {
		for (const env of Object.values(BUILDS)) expect(shipped(env).manifest.name.length).toBeLessThanOrEqual(45);
	});
	it('the Firefox Add-ons build asks for no cookies, and for other sites only when switched on', () => {
		const { manifest } = shipped(BUILDS.firefoxStore);
		expect(manifest.optional_permissions).toEqual(['tabHide']);
		expect(manifest.host_permissions).toEqual(['https://lazyreader.app/*']);
		expect(manifest.optional_host_permissions).toEqual(['https://substack.com/*', 'https://*.substack.com/*', 'https://*/*', 'http://*/*']);
		expect(manifest.optional_host_permissions).toEqual(shipped(BUILDS.store).manifest.optional_host_permissions);
		expect(manifest.version).toBe(shipped(BUILDS.firefox).manifest.version);
	});
	it('phones get no Shortcuts section', () => {
		const html = shipped(BUILDS.firefox).html!;
		for (const [browser, hidden] of [['firefox-mobile', true], ['mobile-safari', true], ['firefox', false], ['chrome', false]] as const) {
			const doc = new DOMParser().parseFromString(html, 'text/html');
			expect(hideShortcutsOnMobile(browser, doc)).toBe(hidden);
			expect(doc.getElementById('shortcuts-section')!.style.display).toBe(hidden ? 'none' : '');
		}
	});
});

describe('reading a page in a hidden tab', () => {
	const asked = async (build: keyof typeof BUILDS) => {
		await open(build);
		const request = vi.mocked((await import('../utils/browser-polyfill')).default.permissions.request);
		request.mockClear();
		const toggle = document.getElementById('finish-toggle') as HTMLInputElement;
		toggle.checked = true;
		toggle.dispatchEvent(new Event('change'));
		return { wanted: request.mock.calls[0][0], note: !document.getElementById('finish-hidden-tab-note')!.hidden };
	};
	const origins = ['https://*/*', 'http://*/*'];
	it('the Firefox Add-ons build asks for it in the same question as the sites', async () => {
		expect(await asked('firefoxStore')).toEqual({ wanted: { origins, permissions: ['tabHide'] }, note: true });
	});
	it('the other Firefox build has it from the start, and the rest never ask', async () => {
		expect(await asked('firefox')).toEqual({ wanted: { origins }, note: true });
		expect(await asked('chrome')).toEqual({ wanted: { origins }, note: false });
		expect(await asked('store')).toEqual({ wanted: { origins }, note: false });
	});
	it('tells how to answer the notice in Zen, and only there', async () => {
		const runtime = (await import('../utils/browser-polyfill')).default.runtime as any;
		const shown = async (build: keyof typeof BUILDS, own: object) => {
			runtime.getBrowserInfo = async () => ({ name: 'Firefox', ...own });
			await open(build);
			await new Promise((r) => setTimeout(r, 0));
			return !document.getElementById('finish-zen-note')!.hidden;
		};
		expect(await shown('firefoxStore', { zen: { version: '1' } })).toBe(true);
		expect(await shown('firefoxStore', {})).toBe(false);
		expect(await shown('store', { zen: { version: '1' } })).toBe(false);
		delete runtime.getBrowserInfo;
	});
});
