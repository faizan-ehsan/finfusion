/**
 * Conventional Commits enforcement.
 * Format: <type>(<scope>): <subject>
 * e.g. feat(ledger): add double-entry posting endpoint
 */
module.exports = {
  extends: ['@commitlint/config-conventional'],
  rules: {
    'type-enum': [
      2,
      'always',
      ['feat', 'fix', 'chore', 'refactor', 'test', 'docs', 'perf', 'build', 'ci', 'revert', 'style'],
    ],
    'scope-case': [2, 'always', 'kebab-case'],
    'subject-case': [0],
  },
};
