# Contributing

```bash
brew install gitleaks   # other platforms: https://github.com/gitleaks/gitleaks#installing
bun install             # also installs the git pre-commit hook
bun test
bun run build:npm
```

`bun run build` also rebuilds `skills/coding-session-time/bin/coding-session-time.js`, the bundle that users install. It is rebuilt and committed only at release time, so leave it out of other commits.

## Secret scanning

[gitleaks](https://github.com/gitleaks/gitleaks) scans the staged changes before every commit (`lefthook.yml`), and the pushed commits in CI (`.github/workflows/gitleaks.yml`). The commit is blocked when a secret is found or when gitleaks is not installed.

- If a real secret is found, remove it from the change. If it was already pushed, revoke it as well.
- If the finding is not a secret, add its fingerprint to `.gitleaksignore`. Do not disable rules or exclude paths.
- When you change the gitleaks version, change `GITLEAKS_VERSION` in the workflow too, so that both scans use the same rules.
