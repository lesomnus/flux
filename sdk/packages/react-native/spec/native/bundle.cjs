// Bundles entry.ts for Android as a release build has it: node spec/native/bundle.cjs <file>
const { mkdirSync } = require('node:fs');
const path = require('node:path');
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
const Metro = require('metro');

const root = path.resolve(__dirname, '../..');
const out = path.resolve(process.argv[2] ?? path.join(root, 'build/entry.js'));

const from = (file) => (file.startsWith(root + path.sep) ? file : __filename);

const config = mergeConfig(getDefaultConfig(root), {
	projectRoot: root,
	watchFolders: [root, path.resolve(root, '../core'), path.resolve(root, '../content'), path.resolve(root, '../react')],
	reporter: { update() {} },
	resolver: {
		// The client and the hooks lie behind links, where another React is.
		resolveRequest: (context, name, platform) =>
			context.resolveRequest(/^[./]/.test(name) ? context : { ...context, originModulePath: from(context.originModulePath) }, name, platform),
	},
});

// Metro makes the file and not where it goes.
mkdirSync(path.dirname(out), { recursive: true });
Metro.runBuild(config, { entry: path.join(__dirname, 'entry.ts'), out, platform: 'android', dev: false, minify: false }).then(
	() => process.exit(0),
	(e) => {
		console.error(e);
		process.exit(1);
	},
);
