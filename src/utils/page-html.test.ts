// @vitest-environment jsdom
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
	it('is empty for an empty post and over the cap', () => {
		expect(postPageHtml('T', ' ')).toBe('');
		expect(postPageHtml('T', 'a'.repeat(MAX_PAGE_HTML_CHARS))).toBe('');
	});
});
