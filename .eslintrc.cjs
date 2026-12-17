const TEST_FILES = ['**/*.test.{ts,tsx}', '**/__fixtures__/**', 'src/test-utils.{ts,tsx}'];
const FIXTURES = {
  group: ['**/__fixtures__/**', '**/__fixtures__'],
  message: 'Test fixtures (invented data) are for tests only.',
};
// Patterns, not exact paths, so `../api.ts` / `../api.js` are caught too. The app's global
// queryClient (src/query.ts) is out as well: scouting reaches the cache through
// useQueryClient(), which tests can give their own client.
const NO_API = [
  {
    group: ['./api', './api.*', '../api', '../api.*', '../../api', '../../api.*'],
    message: 'Scouting reads its data from its provider (src/scouting/data.tsx), not the api.',
  },
  {
    group: ['./query', './query.*', '../query', '../query.*', '../../query', '../../query.*'],
    message: 'Scouting reaches the query cache with useQueryClient(), not the global queryClient.',
  },
];

module.exports = {
  root: true,
  env: { browser: true, es2022: true },
  extends: [
    'eslint:recommended',
    'plugin:react/recommended',
    'plugin:react/jsx-runtime',
    'plugin:react-hooks/recommended',
    'prettier',
  ],
  parserOptions: {
    ecmaVersion: 'latest',
    sourceType: 'module',
    ecmaFeatures: { jsx: true },
  },
  settings: {
    react: { version: 'detect', runtime: 'automatic' },
  },
  plugins: ['react-refresh'],
  // sst.config.ts is SST-owned infra (its own root tsconfig.json + required
  // triple-slash ambient ref); kept out of lint, same as it's out of the type gate.
  ignorePatterns: [
    'dist',
    'node_modules',
    'public',
    '*.config.js',
    '.eslintrc.cjs',
    'sst.config.ts',
    // Generated (npm run vendor:mc-summary): medicoach's summary validator, never hand-edited.
    'src/vendor',
  ],
  rules: {
    'react/prop-types': 'off',
    'react/jsx-no-target-blank': 'off',
    'react/no-unescaped-entities': 'off',
    'react-refresh/only-export-components': 'off',
    'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    'no-empty': ['error', { allowEmptyCatch: true }],
  },
  overrides: [
    {
      // TypeScript files: use the TS parser + the (non-type-checked) recommended
      // ruleset so no parserOptions.project is needed (avoids ESLint-8 project
      // resolution friction). Swap the core no-unused-vars for the TS-aware one.
      files: ['**/*.{ts,tsx}'],
      parser: '@typescript-eslint/parser',
      plugins: ['@typescript-eslint'],
      extends: ['plugin:@typescript-eslint/recommended', 'prettier'],
      rules: {
        'no-unused-vars': 'off',
        '@typescript-eslint/no-unused-vars': [
          'warn',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
        ],
        // Intentional `any` at unavoidable boundaries (generic request<T> default,
        // exceljs interop, dynamic CQI answer maps) — keep visible as a warning
        // during the migration rather than failing the build.
        '@typescript-eslint/no-explicit-any': 'warn',
        // The `cond && fn()` / `cond ? a() : b()` short-circuit-call idiom is used
        // throughout this codebase; allow it (still catches genuinely dead exprs).
        '@typescript-eslint/no-unused-expressions': [
          'error',
          { allowShortCircuit: true, allowTernary: true },
        ],
      },
    },
    {
      // Node-context build/config files (now that vite.config is .ts and no longer
      // matches the *.config.js ignore pattern).
      files: ['vite.config.ts'],
      env: { node: true, browser: false },
    },
    {
      // Test fixtures (invented sample data) are for tests only: no production file may
      // import them.
      files: ['src/**/*.{js,jsx,ts,tsx}'],
      excludedFiles: TEST_FILES,
      rules: {
        'no-restricted-imports': ['error', { patterns: [FIXTURES] }],
      },
    },
    {
      // Operator scouting gets its data only from its provider (src/scouting/data.tsx), whose
      // loaders the host passes in — never from the platform api module directly.
      files: ['src/scouting/**/*.{ts,tsx}'],
      excludedFiles: TEST_FILES,
      rules: {
        'no-restricted-imports': ['error', { patterns: [...NO_API, FIXTURES] }],
      },
    },
    {
      files: TEST_FILES.map((f) => `src/scouting/${f.replace(/^\*\*\//, '**/')}`),
      rules: {
        'no-restricted-imports': ['error', { patterns: NO_API }],
      },
    },
  ],
};
