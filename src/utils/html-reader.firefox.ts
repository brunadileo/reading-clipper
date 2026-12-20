// The Firefox side of html-reader.ts (webpack.config.js swaps it in). Firefox runs
// the background as a page with a DOM, so it reads the HTML itself and holds
// nothing open between reads. It has no offscreen documents.
import { articleHtmlToMarkdown, htmlToArticle } from './html-to-text';
import type * as HtmlReader from './html-reader';

// Typed from the other file, so the two cannot drift apart.
export const extractHtml: typeof HtmlReader.extractHtml = async (html, url) => htmlToArticle(html, url);
export const contentToMarkdown: typeof HtmlReader.contentToMarkdown = async (html, url) => articleHtmlToMarkdown(html, url);
export const releaseHtmlReader: typeof HtmlReader.releaseHtmlReader = async () => {};
