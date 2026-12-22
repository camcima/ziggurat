# Contributing to Ziggurat

Contributions are welcome! This guide covers the development workflow and conventions used in this project.

## Prerequisites

- Node.js 22.13 or later (22, 24 or 26) for development, tests and builds; CI covers all three
- Node.js 24 to cut a release
- pnpm (the version is pinned by `packageManager`; use [Corepack](https://nodejs.org/api/corepack.html) or `npm i -g pnpm`)
- On Windows, use [WSL](https://learn.microsoft.com/windows/wsl/): the release scripts spawn
  `pnpm` and `npm` without a shell, and the git hooks run multi-line `sh` commands
- Docker, only for the Redis and Memcached functional tests

### Node versions

Two different floors apply, and they are not the same number:

| Where                             | Node    | Why                                                                        |
| --------------------------------- | ------- | -------------------------------------------------------------------------- |
| **Developing this repo**          | ≥ 22.13 | pnpm 11 loads the `node:sqlite` builtin, which does not exist before 22.13 |
| **Consuming a published package** | ≥ 22    | The oldest supported Node.js line; Node 20 is end-of-life                  |

The root `package.json` is `private: true`, so its `engines.node` (`>=22.13`) constrains contributors only. The six published packages declare `>=22`. The `compat` CI job runs `scripts/smoke-test.mjs`, which loads every bundle and exercises the core API on Node 22, 24 and 26, so the claim stays honest.

Don't "fix" the mismatch by raising the packages to match the root. They describe different audiences.

## Setup

```bash
git clone https://github.com/camcima/ziggurat.git
cd ziggurat
pnpm install
```

`pnpm install` also installs the git hooks (`prepare` runs `lefthook install`).

## Development workflow

This is a pnpm workspace of six packages under `packages/`, all versioned in lockstep. The root scripts run every package through [Turborepo](https://turborepo.com/):

| Package                    | Directory           |
| -------------------------- | ------------------- |
| `@ziggurat-cache/core`     | `packages/core`     |
| `@ziggurat-cache/redis`    | `packages/redis`    |
| `@ziggurat-cache/memcache` | `packages/memcache` |
| `@ziggurat-cache/sqlite`   | `packages/sqlite`   |
| `@ziggurat-cache/nestjs`   | `packages/nestjs`   |
| `@ziggurat-cache/otel`     | `packages/otel`     |

```bash
pnpm test              # run the unit tests of every package
pnpm run lint          # type check (turbo typecheck), then oxlint
pnpm run format        # format with oxfmt
pnpm run format:check  # check formatting without writing
pnpm run build         # build every package with tsup
pnpm run verify:pack   # pack the tarballs and check them as a consumer would
```

For watch mode, run `pnpm --filter @ziggurat-cache/<package> test:watch`.

CI and the release tooling rely on these scripts plus `test:coverage`, `release`, `release:tag`
and `prepare`; [RELEASING.md](./RELEASING.md#package-setup) lists all of them and the
devDependencies they need.

### Functional tests

The Redis, Memcached and SQLite adapters also have functional tests against real backends:

```bash
docker compose --profile redis --profile memcached up -d
cp .env.example .env    # REDIS_URL and MEMCACHE_URL
pnpm test:functional    # redis, memcache and sqlite

# RedisAdapter against a three-node cluster
docker compose --profile redis-cluster up -d --wait
pnpm test:functional:redis-cluster
```

Each Redis and Memcached suite starts with a connection check that fails when its URL is unset or
the backend does not answer. The SQLite suite needs no service.

## Git hooks

[Lefthook](https://github.com/evilmartians/lefthook) runs these checks:

- **pre-commit** (in parallel): `oxlint --deny-warnings` and `oxfmt --check` on staged files, plus
  `gitleaks git --pre-commit --staged --redact` when [gitleaks](https://github.com/gitleaks/gitleaks) is installed
- **commit-msg**: commitlint validates the message against Conventional Commits
- **pre-push**: gitleaks over the commits being pushed (`@{u}..HEAD`, or `origin/main..HEAD` on a
  branch with no upstream), when installed

Install gitleaks if you can; CI scanning does not replace catching a secret before it is pushed.

## Lint and format

[oxlint](https://oxc.rs/docs/guide/usage/linter) lints with the shared rule set in
`.oxlint/standard.json`, including type-aware rules, and
[oxfmt](https://oxc.rs/docs/guide/usage/formatter) formats in the shared style from
`.oxfmtrc.json`. Both files are copied from the camcima library standard, so change neither here.
Repo-specific lint settings go in `.oxlintrc.json`: turn a rule off only as narrowly as possible,
with the reason in a comment. Format ignores go in `.prettierignore`.

ziggurat also keeps the stricter rules it had under typescript-eslint `strictTypeChecked`: an
override in `.oxlintrc.json` turns them on for `packages/`. The type-aware rules resolve the
`@ziggurat-cache/*` workspace imports through each package's built `dist/`. `pnpm run lint`
builds the dependencies first, but running `oxlint` on its own and the pre-commit hook do not: in
a fresh clone the hook fails with no-unsafe-* errors on "error typed" values until you run
`pnpm run build` once. Rebuild after changing a package's exported types, too, or the packages
that import it are linted against the old `dist/` types.

## Conventional Commits

Commit messages and **pull request titles** must follow
[Conventional Commits](https://www.conventionalcommits.org/), enforced by
[`@commitlint/config-conventional`](https://github.com/conventional-changelog/commitlint/tree/master/%40commitlint/config-conventional).
Pull requests are squash-merged and the squash title is what feeds `CHANGELOG.md`, so the
`pr-title` check enforces it.

```
<type>[optional scope]: <description>

[optional body]

[optional footer(s)]
```

### Types

| Type       | Description                                               |
| ---------- | --------------------------------------------------------- |
| `feat`     | A new feature                                             |
| `fix`      | A bug fix                                                 |
| `docs`     | Documentation only changes                                |
| `style`    | Changes that do not affect the meaning of the code        |
| `refactor` | A code change that neither fixes a bug nor adds a feature |
| `perf`     | A code change that improves performance                   |
| `test`     | Adding missing tests or correcting existing tests         |
| `build`    | Changes that affect the build system or dependencies      |
| `ci`       | Changes to CI configuration files and scripts             |
| `chore`    | Other changes that don't modify src or test files         |
| `revert`   | Reverts a previous commit                                 |

`feat`, `fix`, `perf`, `revert`, `docs` and `refactor` appear in the changelog; the rest are hidden.
Type the title for what the change contains: a `fix:` that also adds public API undersells the release.
Use the package name as the scope when a change touches one package.

### Examples

```
feat(redis): add connection pooling support
fix(core): prevent stampede when TTL is zero
docs: update getting started guide
test(memcache): add integration tests for mget
chore: bump typescript to 5.6
```

### Breaking changes

Indicate breaking changes with a `!` after the type/scope, or with a `BREAKING CHANGE:` footer:

```
feat(core)!: change CacheManager constructor signature

BREAKING CHANGE: The `layers` option is now required.
```

## Making changes

1. Create a feature branch from `main`.
2. Make your changes, with tests for any new or changed behavior.
3. Make sure `pnpm test`, `pnpm run lint` and `pnpm run format:check` pass.
4. Update the documentation if the public API changes.
5. Open a pull request. CI must pass (`ci-ok` is the required check, plus `pr-title`).

## Dependencies

- pnpm refuses packages published less than 7 days ago (`minimumReleaseAge`); Dependabot waits
  the same 7 days before opening a PR.
- Install scripts are denied by default. Allowing one means an `allowBuilds` entry in
  `pnpm-workspace.yaml` with a reason.
- Security advisories are scanned by OSV-Scanner and the scan blocks CI. Ignoring one needs a
  per-advisory `[[IgnoredVulns]]` entry in `osv-scanner.toml` with an `ignoreUntil` date at most
  90 days out and a reason.

## Releasing

Maintainers: see [RELEASING.md](./RELEASING.md). Releases are published by CI; nothing is
published from a laptop.

## License

By contributing, you agree that your contributions will be licensed under the project's license.
