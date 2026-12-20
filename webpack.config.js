const path = require('path');
const fs = require('fs');
const CopyPlugin = require('copy-webpack-plugin');
const MiniCssExtractPlugin = require('mini-css-extract-plugin');
const ZipPlugin = require('zip-webpack-plugin');
const package = require('./package.json');
const webpack = require('webpack');
const TerserPlugin = require('terser-webpack-plugin');

// Remove .DS_Store files
function removeDSStore(dir) {
	const files = fs.readdirSync(dir);
	files.forEach(file => {
		const filePath = path.join(dir, file);
		if (fs.statSync(filePath).isDirectory()) {
			removeDSStore(filePath);
		} else if (file === '.DS_Store') {
			fs.unlinkSync(filePath);
		}
	});
}

// READ-385: drops the Settings rows of the experimental syncs from the store copy of
// settings.html. A row is a <div class="lr-row sync-service" data-service="..."> that
// closes with </div> at the same (seven tab) indent; the note under the rows goes too.
// Fails the build when nothing matched, so a reformatted page cannot slip through.
const EXPERIMENTAL_ROW = /\t{7}<div class="lr-row sync-service" data-service="(?:instagram|medium|youtube|reddit|x|threads|linkedin|tiktok)">[\s\S]*?\n\t{7}<\/div>\n/g;
const EXPERIMENTAL_NOTE = /\t{6}<p class="lr-help">These sites have no official way to do this, so a sync can stop working without notice\.<\/p>\n/;
function stripExperimentalSyncRows(html) {
	const out = html.replace(EXPERIMENTAL_ROW, '').replace(EXPERIMENTAL_NOTE, '');
	const left = out.match(/data-service="(instagram|medium|youtube|reddit|x|threads|linkedin|tiktok)"/g);
	if (left || out === html) throw new Error('settings.html: experimental sync rows were not stripped for the store build');
	return out;
}

module.exports = (env, argv) => {
	const isFirefox = env.BROWSER === 'firefox';
	const isSafari = env.BROWSER === 'safari';
	const isProduction = argv.mode === 'production';
	// READ-48: STORE=1 builds the store package (Chrome Web Store and Edge, or
	// Firefox Add-ons with BROWSER=firefox): trimmed manifest, no key, no source
	// maps, own zip name. The default build stays as it is.
	const isStore = !!env.STORE && !isSafari;
	// READ-383: the Safari build ships inside the Lazy Reader app. It saves pages
	// only, like the store build, and leaves out the files it never opens.
	const pageSaveOnly = isStore || isSafari;

	const getOutputDir = () => {
		if (isProduction) {
			if (isStore) return isFirefox ? 'dist_firefox_store' : 'dist_store';
			return isFirefox ? 'dist_firefox' : (isSafari ? 'dist_safari' : 'dist');
		} else {
			return isFirefox ? 'dev_firefox' : (isSafari ? 'dev_safari' : 'dev');
		}
	};

	const outputDir = getOutputDir();
	const browserName = isFirefox ? 'firefox' : (isSafari ? 'safari' : 'chrome');

	const mainConfig = {
		mode: argv.mode,
		entry: {
			popup: './src/core/popup.ts',
			content: './src/content.ts',
			background: './src/background.ts',
			style: './src/style.scss',
			'lazyreader-relay': './src/lazyreader-relay.ts',
			...(isSafari ? {} : {
				'content-loader': './src/content-loader.ts',
				settings: './src/core/settings.ts',
				highlights: './src/core/highlights.ts',
				'reader-page': './src/core/reader-view.ts',
				highlighter: './src/highlighter.scss',
				reader: './src/reader.scss',
				'reader-script': './src/reader-script.ts',
				offscreen: './src/offscreen.ts'
			})
		},
		output: {
			path: path.resolve(__dirname, outputDir),
			filename: '[name].js',
			module: false,
		},
		devtool: isProduction ? false : 'source-map',
		optimization: {
			minimize: true,
			minimizer: [
				new TerserPlugin({
					terserOptions: {
						mangle: false,
						compress: {
							defaults: true,
							global_defs: {
								DEBUG_MODE: !isProduction
							},
							unused: true,
							dead_code: true,
							passes: 2,
							ecma: 2020,
							module: false
						},
						format: {
							ascii_only: true,
							comments: false,
							ecma: 2020
						},
						module: false,
						toplevel: true,
						keep_classnames: true,
						keep_fnames: true
					},
					extractComments: false
				})
			],
			moduleIds: 'named',
			chunkIds: 'named'
		},
		experiments: {
			outputModule: false,
		},
		resolve: {
			extensions: ['.ts', '.js'],
			alias: {
				'./utils/browser-polyfill': path.resolve(__dirname, 'node_modules/webextension-polyfill/dist/browser-polyfill.min.js'),
				'../utils/browser-polyfill': path.resolve(__dirname, 'node_modules/webextension-polyfill/dist/browser-polyfill.min.js')
			}
		},
		module: {
			rules: [
				{
					test: /\.tsx?$/,
					use: [
						{
							loader: 'ts-loader',
							options: {
								compilerOptions: {
									module: 'ES2020'
								}
							}
						}
					],
					exclude: /node_modules/,
				},
				{
					test: /\.scss$/,
					use: [
						MiniCssExtractPlugin.loader,
						{
							loader: 'css-loader',
							options: {
								sourceMap: !isProduction,
								// fonts/ urls (settings page, READ-197) are copied as they are
								// and resolve next to the css file in the output folder.
								url: { filter: (url) => !url.startsWith('fonts/') }
							}
						},
						{
							loader: 'sass-loader',
							options: {
								sourceMap: !isProduction
							}
						}
					]
				}
			]
		},
		plugins: [
			// READ-385: the store build carries no experimental sync code. Every such module
			// resolves to one stub (src/utils/experimental-syncs.store.ts).
			...(isStore ? [
				new webpack.NormalModuleReplacementPlugin(
					/[\\/](instagram-sync|youtube-sync|medium-sync|medium-runner|reddit-sync|x-sync|threads-sync|linkedin-sync|tiktok-sync|sapisid-hash|admin-role|in-page-deps)$/,
					path.resolve(__dirname, 'src/utils/experimental-syncs.store.ts')
				),
				// The site list and the cookies request of the hidden syncs (Settings): Substack only.
				new webpack.NormalModuleReplacementPlugin(
					/[\\/]sync-origins$/,
					path.resolve(__dirname, 'src/utils/sync-origins.store.ts')
				)
			] : []),
			// Firefox reads fetched HTML in its background page; the others have a service worker
			// without a DOM and ask the offscreen document (src/utils/html-reader.ts).
			...(isFirefox ? [
				new webpack.NormalModuleReplacementPlugin(
					/[\\/]html-reader$/,
					path.resolve(__dirname, 'src/utils/html-reader.firefox.ts')
				)
			] : []),
			new CopyPlugin({
				patterns: [
					{ 
						from: isFirefox ? (isStore ? "src/manifest.firefox.store.json" : "src/manifest.firefox.json") :
							  (isSafari ? "src/manifest.safari.json" : (isStore ? "src/manifest.store.json" : "src/manifest.chrome.json")), 
						to: "manifest.json" 
					},
					// iPhone, iPad and Mac share this folder. The Mac app puts this one in the place of
					// manifest.json when it is built: only there waiting saves are finished.
					...(isSafari ? [{ from: "src/manifest.safari-mac.json", to: "manifest.mac.json" }] : []),
					...(pageSaveOnly ? [
						{ from: "LICENSE", to: "LICENSE", toType: "file" },
						{ from: "THIRD-PARTY.txt", to: "THIRD-PARTY.txt", toType: "file" }
					] : []),
					{ from: "src/popup.html", to: "popup.html" },
					// The page the hidden reading tab starts and rests on (waiting-runner.ts).
					...(isFirefox ? [{ from: "src/blank.html", to: "blank.html" }] : []),
					...(isSafari ? [] : [
						{ from: "src/offscreen.html", to: "offscreen.html" },
						{ from: "src/side-panel.html", to: "side-panel.html" },
						{
							from: "src/settings.html",
							to: "settings.html",
							// READ-385: the store copy has no rows for the experimental syncs (and no note about them).
							...(isStore ? { transform: (content) => stripExperimentalSyncRows(content.toString()) } : {}),
						},
						{ from: "src/highlights.html", to: "highlights.html" },
						{ from: "src/reader.html", to: "reader.html" }
					]),
					{ from: "src/icons", to: "icons" },
					{ from: "src/fonts", to: "fonts" },
					{ from: "node_modules/webextension-polyfill/dist/browser-polyfill.min.js", to: "browser-polyfill.min.js" },
					{ from: "src/flatten-shadow-dom.js", to: "flatten-shadow-dom.js" },
					{
						from: 'src/_locales',
						to: '_locales'
					}
				],
			}),
			new MiniCssExtractPlugin({
				filename: '[name].css'
			}),
			{
				apply: (compiler) => {
					compiler.hooks.afterEmit.tap('RemoveDSStore', (compilation) => {
						removeDSStore(path.resolve(__dirname, outputDir));
					});
				}
			},
			new webpack.DefinePlugin({
				'process.env.NODE_ENV': JSON.stringify(argv.mode),
				'DEBUG_MODE': JSON.stringify(!isProduction),
				'STORE_BUILD': JSON.stringify(pageSaveOnly),
				'SAFARI_APP': JSON.stringify(isSafari)
			}),
			...(isProduction ? [
				new ZipPlugin({
					path: path.resolve(__dirname, 'builds'),
					filename: isStore
						? `lazyreader-clipper-${package.version}-${browserName}.zip`
						: `lazyreader-clipper-${package.version}-${browserName}-local.zip`,
				})
			] : [])
		]
	};

	return [mainConfig];
};
