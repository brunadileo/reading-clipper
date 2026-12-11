// READ-385: the store zips (Chrome and Edge) must carry none of the experimental sync
// code. Usage: node scripts/check-store-bundle.mjs <store zip | directory> [--expect-present]
// Fails (exit 1) if any marker below is found in a .js or .html file. With --expect-present it
// instead fails if a marker is missing: run it on a normal build to prove the markers
// are still real strings of the sync code.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// One string literal per sync that minification keeps, from its own module.
const MARKERS = {
	instagram: '936619743392459',
	'instagram (saved feed)': 'api/v1/feed/saved/posts',
	threads: '238260118697367',
	x: '_8aYOgEDz35BrBcBal1-_w',
	tiktok: 'api/collection/item_list',
	reddit: 'api/me.json',
	youtube: '2.20261002.10.00',
	'youtube (SAPISID cookie)': '__Secure-3PAPISID',
	'admin role check': 'getMyRole',
	linkedin: 'csrf-token',
	medium: 'Catalog:',
	'in-page fetch helper': 'pageFetch',
	'Settings rows (.html)': 'data-service="instagram"',
	'site list (settings.js)': 'static.cdninstagram.com',
	'site list (tiktok)': 'www.tiktok.com',
	'cookies access': 'chrome.cookies',
};

const [target, flag] = process.argv.slice(2);
if (!target) {
	console.error('usage: node scripts/check-store-bundle.mjs <store zip | directory> [--expect-present]');
	process.exit(2);
}
const expectPresent = flag === '--expect-present';

let dir = target;
if (target.endsWith('.zip')) {
	dir = mkdtempSync(join(tmpdir(), 'store-bundle-'));
	execFileSync('unzip', ['-q', target, '-d', dir]);
}

function jsFiles(d) {
	return readdirSync(d).flatMap((name) => {
		const p = join(d, name);
		return statSync(p).isDirectory() ? jsFiles(p) : p.endsWith('.js') || p.endsWith('.html') ? [p] : [];
	});
}

const files = jsFiles(dir).map((p) => [p, readFileSync(p, 'utf8')]);
let bad = 0;
for (const [label, marker] of Object.entries(MARKERS)) {
	const hits = files.filter(([, text]) => text.includes(marker)).map(([p]) => p.slice(dir.length + 1));
	const ok = expectPresent ? hits.length > 0 : hits.length === 0;
	if (!ok) bad++;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${hits.length ? `found in ${hits.join(', ')}` : 'not found'}`);
}
console.log(bad ? `${bad} marker(s) wrong` : expectPresent ? 'all markers present' : 'store bundle has no experimental sync code');
process.exit(bad ? 1 : 0);
