# Releasing

Most of a release is automatic: push a `v*` tag and
`.github/workflows/release.yml` runs every gate, publishes to npm, attaches the
MCPB bundle to a GitHub Release and publishes to the MCP Registry.

The first release needs one person to make some decisions, because they depend
on who owns the project. `node scripts/preflight-release.mjs` refuses to release
until they are made, so run it at any point to see what is left.

Steps marked `[R]` come from the npm, GitHub and MCP Registry documentation as
read in October 2026. They have never been run for this project, because nothing
has been published yet.

## Before the first push

[FIRST-PUSH.md](FIRST-PUSH.md) has the ordered commands for push day. This section
explains what they do.

**Decide what to do about the git history.** A push publishes every commit, not
just the latest files, and rewriting history after people have cloned it does
not recall anything. Preflight scans the history, and that check passes: every
author and committer is a noreply address, and no commit adds a home directory.

It cannot see everything, because it only knows the names in git config and the
account on this machine. Pass any others in `EMBEDDED_MCP_PREFLIGHT_DENY`, separated
by commas. One known item remains: the initial commit holds two Bluetooth headset
model names in an `arduino-cli` capture. They are product names, not a person's, and
they have been removed from the current tree. Removing them from history means
`git filter-repo` or a fresh root commit, and it has to happen before the push.

**Set the file mode on the launcher,** which Windows cannot do by itself:

```bash
git update-index --chmod=+x bin/embedded-mcp.js
```

**Fill in the owner.** Run this with the real GitHub user or organisation:

```bash
node scripts/set-owner.mjs <owner>
```

It checks the name, refuses a dirty tree, makes the changes below all together or
not at all, prints a summary, and runs preflight. It commits nothing. The values are
left out of the repository until then rather than guessed, because a wrong URL would
ship in the package and fail provenance. Preflight refuses anything still unfilled.

`package.json` gains:

```json
"repository": { "type": "git", "url": "git+https://github.com/OWNER/embedded-mcp.git" },
"homepage": "https://github.com/OWNER/embedded-mcp#readme",
"bugs": { "url": "https://github.com/OWNER/embedded-mcp/issues" },
"mcpName": "io.github.OWNER/embedded-mcp",
```

`server.json`: `"name"` becomes `io.github.OWNER/embedded-mcp`, equal to that `mcpName`,
and it gains `"repository": { "url": "https://github.com/OWNER/embedded-mcp", "source": "github" }`.

`packaging/mcpb/manifest.json` gains
`"repository": { "type": "git", "url": "https://github.com/OWNER/embedded-mcp.git" }`
and `"support": "https://github.com/OWNER/embedded-mcp/issues"`.

Also finish `CHANGELOG.md`: remove the `TODO(integrator)` marker and turn
`[Unreleased]` into a dated `[0.1.0]` entry.

## Set up the services

These are done once, by hand, on each website.

**GitHub** `[R]`:

1. Create the repository and push.
2. Turn on private vulnerability reporting under Settings, Advanced Security.
   `SECURITY.md` sends people there, and the link fails until this is on.
3. Create an environment named `release` under Settings, Environments, and add
   yourself as a required reviewer. Every npm publish then waits for your approval.
4. Add a tag ruleset under Settings, Rules, Rulesets, targeting `v*`, with
   `Restrict creations`, `Restrict updates` and `Restrict deletions` on, and only
   yourself on the bypass list. GitHub has no rule that ties a tag to a branch, so
   this limits who can make a release tag. The `check-tag` job is what refuses a tag
   that is not on `main`, and a workflow file on a side branch can be edited to skip
   it, so the ruleset is what stops that.

**npm** `[R]`: a brand-new package cannot use trusted publishing, because the
settings page that configures it belongs to a package that already exists. So:

1. Check that `embedded-mcp` is still unclaimed. It was free on 2026-10-31.
2. Publish the first version by hand, after `npm login`, from a clean checkout of
   the release commit. `prepublishOnly` runs all the gates, including preflight:

   ```bash
   npm publish --access public
   ```

   This one version has no provenance, which is the only way to start. If you
   would rather keep `0.1.0` for the automated run, publish a prerelease here
   instead. Follow steps 1 to 3 of [Every release](#every-release) for a version
   such as `0.1.0-rc.0`, because preflight wants the same version everywhere and
   a changelog entry for it. Then add `--tag next`, because npm 11 refuses to
   publish a prerelease without a tag:

   ```bash
   npm publish --access public --tag next
   ```

3. On npmjs.com, open the package's settings and add a trusted publisher:
   GitHub Actions, your owner, repository `embedded-mcp`, workflow `release.yml`,
   environment `release`.
4. In that same form, **tick the option allowing `npm publish`.** Configurations
   created since September 2026 allow only `npm stage publish` by default, and
   `release.yml` runs `npm publish`, so it would otherwise be rejected.
5. Complete a publish through it within 2 days, or the configuration expires.

**MCP Registry** `[R]`: nothing to set up. The workflow logs in with GitHub OIDC,
which works for the `io.github.OWNER` namespace of the repository it runs in.

## Every release

1. Set the same version in `package.json`, `server.json` (twice) and
   `packaging/mcpb/manifest.json`.
2. Move the `[Unreleased]` notes in `CHANGELOG.md` to a dated heading for that
   version. Those notes become the GitHub Release text.
3. Run `npm install --package-lock-only` so the lockfile has the new version.
4. Run the gates and preflight:

   ```bash
   npm run lint && npm run typecheck && npm run build && npm test && npm run test:mcp
   node scripts/preflight-release.mjs
   ```

5. Commit, then tag and push:

   ```bash
   git tag v1.2.3
   git push origin main v1.2.3
   ```

   The tag has to point at a commit on `main`, or the `check-tag` job stops the
   run before anything publishes.

6. Approve the `release` environment when GitHub asks.

A version with a hyphen, such as `1.2.3-rc.1`, publishes to the `next` dist-tag,
is marked as a prerelease on GitHub and is left out of the MCP Registry.

## When a release fails

Re-run the failed jobs. The npm and GitHub Release steps both notice work that is
already done, so a re-run is safe. A version that reached npm cannot be published
again with different content: fix forward with a new patch version.

If `check-tag` refused the tag, nothing was published, and its error says what to
do. When `main` just had not caught up, push `main` and re-run the failed jobs. When
`main` will never hold that commit, as after a squash or rebase merge, delete the
tag, then tag the commit on `main` and push that tag.

## What a tag does

| Job | Permissions | Does |
| --- | --- | --- |
| `check-tag` | `contents: read` | Refuses a tag not on `main`, and decides whether it is a prerelease |
| `gates` | `contents: read` | Runs all of `ci.yml` |
| `package` | `contents: read` | `npm pack`, preflight, installs the tarball, builds the MCPB |
| `publish-npm` | `id-token: write` | Publishes that exact tarball with provenance |
| `github-release` | `contents: write` | Creates the release and attaches the `.mcpb` |
| `mcp-registry` | `id-token: write` | Publishes `server.json`, except for a prerelease |

## The MCPB bundle in the registry

`server.json` lists the npm package only. The registry can also list the bundle,
as a `registryType: "mcpb"` entry with the GitHub Release URL as `identifier` and
a `fileSha256`. `scripts/build-mcpb.mjs` prints that hash. It needs a URL that
exists only once the owner is known, so it is not there yet.
