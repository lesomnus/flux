const at = (p) => `<rootDir>/${p}`;

module.exports = {
	preset: '@react-native/jest-preset',
	testMatch: [at('spec/**/*.spec.{ts,tsx}')],
	moduleNameMapper: {
		// The sources, as the suite of the rest of the SDK does.
		'^@lesomnus/flux$': at('../core/src/index.ts'),
		'^@lesomnus/flux-content$': at('../content/src/index.ts'),
		'^@lesomnus/flux-react$': at('../react/src/index.ts'),
		'^@lesomnus/flux-react-native$': at('src/index.ts'),
		'^@lesomnus/flux-testing$': at('../testing/src/index.ts'),
		// They lie outside of this folder, where another React may be installed.
		'^react$': at('node_modules/react'),
		'^react/(.*)$': at('node_modules/react/$1'),
		'^ws$': at('node_modules/ws'),
	},
	setupFilesAfterEnv: [at('spec/setup.ts')],
	testTimeout: 20_000,
};
