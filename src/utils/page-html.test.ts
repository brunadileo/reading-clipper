// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { cleanPageHtml, MAX_PAGE_HTML_CHARS, postPageHtml } from './page-html';

const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');

describe('cleanPageHtml (READ-600)', () => {
	it('takes out what the iPhone sheet takes out and keeps the article', () => {
		const doc = parse(`<html><head><title>T</title><style>p{}</style><link rel="stylesheet" href="a.css"><link rel="canonical" href="https://a.b/c"><script>x()</script></head>
			<body><h2>Head</h2><p>One <a href="https://e.com">link</a></p><svg><path/></svg><noscript>n</noscript><iframe src="https://f"></iframe><template>t</template>
			<img src="data:image/png;base64,AAA" alt="inline"><img src="https://a.b/i.png" srcset="data:image/png;base64,BBB"></body></html>`);
		const html = cleanPageHtml(doc);
		expect(html).not.toMatch(/<script|<style|<svg|<noscript|<iframe|<template|stylesheet|data:/);
		expect(html).toContain('<h2>Head</h2>');
		expect(html).toContain('<a href="https://e.com">link</a>');
		expect(html).toContain('alt="inline"');
		expect(html).toContain('src="https://a.b/i.png"');
		expect(html).toContain('rel="canonical"');
	});
	const PRIVATE = `<html data-user="u-77" data-theme-state='{"k":1}'><head><meta name="csrf-token" content="SECRET1"><meta property="app:session" content="SECRET2"><meta name="description" content="About rivers"><!-- SECRET3 --></head>
		<body onload="SECRET4()"><form><input type="hidden" name="authenticity_token" value="SECRET5"><input type="email" value="SECRET6@example.com"><textarea>SECRET7</textarea><select><option value="SECRET8">SECRET9</option></select><button value="SECRET10" onclick="go('SECRET11')">Go</button></form>
		<p data-props='{"t":"SECRET12"}' nonce="SECRET13">Text<!-- SECRET14 --> goes on</p><pre data-lang="js"><code>x</code></pre><img data-src="https://a.b/lazy.png" alt="lazy"><ol><li value="3">third</li></ol>
		<div contenteditable="true" role="textbox"><p>SECRET15 draft</p></div><div contenteditable="" role="textbox">SECRET16</div><div contenteditable="true"><p>An editable article</p></div><div contenteditable="false" role="textbox">Read only</div></body></html>`;
	it('takes out session keys, form fields, comments, code and data attributes', () => {
		const html = cleanPageHtml(parse(PRIVATE));
		expect(html).not.toMatch(/SECRET|onclick|onload|<input|<textarea|<select|<!--|data-user|data-props|data-theme-state/);
		expect(html).toContain('<p>Text goes on</p>');
		expect(html).toContain('content="About rivers"');
		expect(html).toContain('An editable article');
		expect(html).toContain('Read only');
	});
	it('keeps the attributes the reader looks at', () => {
		const html = cleanPageHtml(parse(PRIVATE));
		expect(html).toContain('data-lang="js"');
		expect(html).toContain('data-src="https://a.b/lazy.png"');
		expect(html).toContain('<li value="3">');
	});
	// GET_PAGE_TEXT_JS: the path of the sheet's script in a lazyreader checkout. Skipped without one.
	it.skipIf(!process.env.GET_PAGE_TEXT_JS)('gives the same HTML as the iPhone sheet', () => {
		const doc = parse(PRIVATE);
		const sheet = new Function('document', `${readFileSync(process.env.GET_PAGE_TEXT_JS!, 'utf8')}; return new GetPageText().pageHtml();`);
		expect(cleanPageHtml(doc)).toBe(sheet(doc));
	});
	it('leaves the page on screen as it was', () => {
		const doc = parse('<body><script>x()</script><p>a</p></body>');
		cleanPageHtml(doc);
		expect(doc.querySelector('script')).not.toBeNull();
	});
	it('takes out what the clipper put on the page', () => {
		const html = cleanPageHtml(parse('<body><p>a</p><div class="obsidian-highlighter-menu">Clip 3</div><div id="obsidian-clipper-container">panel</div></body>'));
		expect(html).toContain('<p>a</p>');
		expect(html).not.toMatch(/Clip 3|panel/);
	});
	it('is empty in Reader mode, where the document is no longer the site', () => {
		expect(cleanPageHtml(parse('<html class="obsidian-reader-active"><body><p>a</p></body></html>'))).toBe('');
	});
	it('is empty over the cap, whole up to it', () => {
		expect(cleanPageHtml(parse(`<body><p>${'a'.repeat(MAX_PAGE_HTML_CHARS)}</p></body>`))).toBe('');
		expect(cleanPageHtml(parse(`<body><p>${'a'.repeat(1000)}</p></body>`)).length).toBeGreaterThan(1000);
	});
});

describe('postPageHtml (READ-600)', () => {
	it('puts the post in a page under its title', () => {
		const doc = parse(postPageHtml('A < B & C', '<p>One</p><h2>Two</h2>'));
		expect(doc.title).toBe('A < B & C');
		expect(doc.querySelector('article h1')?.textContent).toBe('A < B & C');
		expect(doc.querySelector('article h2')?.textContent).toBe('Two');
	});
	it('takes out scripts, frames, svg and inline images', () => {
		const html = postPageHtml('T', '<p>a</p><script>x("</p>")</script><svg viewBox="0"><path/></svg><iframe src="https://f"></iframe><img alt="k" src="data:image/png;base64,AA">');
		expect(html).not.toMatch(/<script|<svg|<iframe|data:/);
		expect(html).toContain('<p>a</p>');
		expect(html).toContain('alt="k"');
	});
	it('takes out form fields, comments, code and data attributes by their names too', () => {
		const html = postPageHtml('T', `<!-- SECRET1 --><form><input type="hidden" value="SECRET2"><textarea>SECRET3</textarea><select><option>SECRET4</option></select></form>
			<p data-attrs='{"a":"b > c SECRET5"}' onclick="x('SECRET6')" title="a data-x=1 b">One</p><img data-src="https://a.b/i.png" alt="1 > 0"><a href="https://e.com/?a=1&amp;b=2">link</a><ol><li value="3">c</li></ol>`);
		expect(html).not.toMatch(/SECRET|<input|<textarea|<select|onclick|data-attrs|<!--/);
		expect(html).toContain('title="a data-x=1 b">One</p>');
		expect(html).toContain('<img data-src="https://a.b/i.png" alt="1 > 0">');
		expect(html).toContain('<a href="https://e.com/?a=1&amp;b=2">link</a>');
		expect(html).toContain('<li value="3">');
	});
	it('is empty for an empty post and over the cap', () => {
		expect(postPageHtml('T', ' ')).toBe('');
		expect(postPageHtml('T', 'a'.repeat(MAX_PAGE_HTML_CHARS))).toBe('');
	});
});
