export default {
    testEnvironment: 'node',

    // Treat TS files as ESM for Jest runtime
    extensionsToTreatAsEsm: ['.ts', '.tsx'],

    transform: {
        // Babel strips TS types (TypeScript 7 has no JS compiler API for
        // ts-jest); type checking happens via `tsc` at build time.
        '^.+\\.(ts|tsx)$': [
            'babel-jest',
            {
                presets: [
                    ['@babel/preset-env', { targets: { node: 'current' }, modules: false }],
                    '@babel/preset-typescript',
                ],
            },
        ],
        '^.+\\.(js|jsx)$': 'babel-jest',
    },

    // Transform specific ESM node_modules packages.
    // Include docpouch-client and socket.io-client (add others if needed).
    transformIgnorePatterns: ['/node_modules/(?!(docpouch-client|socket.io-client)/)'],

    // Allow relative TS imports written with ".js" suffix
    moduleNameMapper: {
        '^(\\.{1,2}/.*)\\.js$': '$1',
        '^docpouch-client$': '<rootDir>/test/mocks/docpouch-client.js',
        // Escape hatch for tests that exercise the REAL published client
        // package against the server (see passkey.client.test.ts).
        '^docpouch-client-real$': '<rootDir>/node_modules/docpouch-client/dist/index.js'
    },


    testMatch: ['**/test/**/*.test.ts'],
    verbose: true,
    forceExit: true,
    clearMocks: true,
    resetMocks: true,
    restoreMocks: true,
    testTimeout: 10000,
    setupFilesAfterEnv: ['<rootDir>/test/setup/jestSetup.cts'],
    globalSetup: '<rootDir>/test/setup/globalSetup.ts',
    globalTeardown: '<rootDir>/test/setup/globalTeardown.ts',
};