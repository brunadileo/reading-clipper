// Where the HTML reader (Defuddle) may live. Chrome, Edge and Safari run background.js
// as a service worker without a DOM, so it must not be in there; the Firefox builds
// read pages in the background and need it (src/utils/html-reader.ts).
// Usage: node scripts/check-background-bundle.mjs <build folder>...
// The manifest of each folder says which of the two it has to be.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// A string Defuddle keeps through minification and nothing else in the background uses.
const MARKER = 'data-defuddle';

const dirs = process.argv.slice(2);
if (!dirs.length) {
	console.error('usage: node scripts/check-background-bundle.mjs <build folder>...');
	process.exit(2);
}
let bad = 0;
for (const dir of dirs) {
	const { background } = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
	const wanted = !!background.scripts;
	const found = readFileSync(join(dir, 'background.js'), 'utf8').includes(MARKER);
	if (found !== wanted) bad++;
	console.log(`${found === wanted ? 'ok  ' : 'FAIL'} ${dir}: background.js ${found ? 'reads HTML itself' : 'has no HTML reader'}${found === wanted ? '' : `, expected ${wanted ? 'one' : 'none'}`}`);
}
process.exit(bad ? 1 : 0);
