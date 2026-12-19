// READ-632: the saved lists send the pictures of a post, and page clips of a post leave the comments out.
import { describe, it, expect } from 'vitest';
import { parseTweet, toPost, threadPost } from './x-sync';
import { parseSavedMedia } from './threads-sync';
import { parseEntity } from './linkedin-sync';
import { buildReadingCaptureBody } from './reading-sender';
import { defuddleOptions } from './store-build';

const tweet = (id: string, media: any[]) => ({
	rest_id: id,
	core: { user_results: { result: { rest_id: '7', core: { screen_name: 'ana', name: 'Ana' } } } },
	legacy: { full_text: `post ${id}`, extended_entities: { media } },
});
const photo = (n: string) => ({ type: 'photo', url: `https://t.co/${n}`, media_url_https: `https://pbs.twimg.com/media/${n}.jpg` });
const video = { type: 'video', url: 'https://t.co/v', media_url_https: 'https://pbs.twimg.com/poster.jpg' };

const image = (n: string) => ({ image_versions2: { candidates: [{ url: `https://cdn.example/${n}.jpg`, width: 1080 }, { url: `https://cdn.example/${n}-small.jpg`, width: 320 }] } });
const threads = (...posts: any[]) =>
	parseSavedMedia({ edges: [{ node: { thread_items: posts.map((post) => ({ post })) } }] }).posts[0];
const threadsPost = (user: string, extra: object) => ({ pk: '1', code: 'abc', user: { username: user }, caption: { text: 'words' }, ...extra });

describe('pictures of a saved post', () => {
	it('X: photos are sent, a video poster is not', () => {
		expect(toPost(parseTweet(tweet('1', [photo('a'), video, photo('b')]))!).images).toEqual([
			'https://pbs.twimg.com/media/a.jpg',
			'https://pbs.twimg.com/media/b.jpg',
		]);
		expect(toPost(parseTweet(tweet('2', []))!).images).toBeUndefined();
	});

	it('X: a thread sends every picture of its posts in order', () => {
		const a = parseTweet(tweet('1', [photo('a')]))!;
		const b = parseTweet(tweet('2', [photo('b')]))!;
		expect(threadPost(toPost(b), [a, b]).images).toEqual(['https://pbs.twimg.com/media/a.jpg', 'https://pbs.twimg.com/media/b.jpg']);
	});

	it('Threads: one picture, a carousel, and no video poster', () => {
		expect(threads(threadsPost('ana', image('a'))).images).toEqual(['https://cdn.example/a.jpg']);
		expect(threads(threadsPost('ana', { ...image('cover'), carousel_media: [image('a'), image('b')] })).images).toEqual([
			'https://cdn.example/a.jpg',
			'https://cdn.example/b.jpg',
		]);
		expect(threads(threadsPost('ana', { ...image('poster'), video_versions: [{ url: 'v' }] })).images).toBeUndefined();
	});

	it("Threads: only the author's pictures, not another user's in the same thread", () => {
		const post = threads(threadsPost('ana', image('a')), threadsPost('bob', image('b')), threadsPost('ana', image('c')));
		expect(post.images).toEqual(['https://cdn.example/a.jpg', 'https://cdn.example/c.jpg']);
	});

	it("Threads: another user's words are not the post", () => {
		const post = threads(threadsPost('ana', { caption: { text: 'ana one' } }), threadsPost('bob', { caption: { text: 'bob says' } }), threadsPost('ana', { caption: { text: 'ana two' } }));
		expect(post.text).toContain('ana one');
		expect(post.text).toContain('ana two');
		expect(post.text).not.toContain('bob');
	});

	it('LinkedIn: the embedded picture, at its widest', () => {
		const post = parseEntity({
			trackingUrn: 'urn:li:activity:1',
			summary: { text: 'words' },
			entityEmbeddedObject: {
				image: { attributes: [{ detailData: { vectorImage: { rootUrl: 'https://media.example/x/', artifacts: [
					{ width: 200, fileIdentifyingUrlPathSegment: 'small' },
					{ width: 800, fileIdentifyingUrlPathSegment: 'big' },
				] } } }] },
			},
		})!;
		expect(post.images).toEqual(['https://media.example/x/big']);
		expect(parseEntity({ trackingUrn: 'urn:li:activity:2', summary: { text: 'words' } })!.images).toBeUndefined();
	});

	it('the save carries them', () => {
		const base = { url: 'https://x.com/a/status/1', title: 't', siteName: 'X', text: 'words' };
		expect(buildReadingCaptureBody({ ...base, images: ['https://pbs.twimg.com/a.jpg'] }).images).toEqual(['https://pbs.twimg.com/a.jpg']);
		expect(buildReadingCaptureBody({ ...base, images: [] })).not.toHaveProperty('images');
	});
});

describe('page clips of a post', () => {
	it('leave the comments out on X, Threads and LinkedIn only', () => {
		for (const url of ['https://x.com/a/status/1', 'https://www.threads.com/@a/post/b', 'https://www.linkedin.com/feed/update/urn:li:activity:1/']) {
			expect(defuddleOptions(url, false)).toMatchObject({ includeReplies: false });
		}
		expect(defuddleOptions('https://www.reddit.com/r/a/comments/b/', false)).not.toHaveProperty('includeReplies');
	});
});
