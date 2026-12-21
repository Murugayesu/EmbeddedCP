# Releasing

Most of a release is automatic: push a `v*` tag and
`.github/workflows/release.yml` runs every gate, publishes to npm, attaches the
MCPB bundle and its checksum to a GitHub Release and publishes to the MCP Registry.

The first release needs one person to make some decisions, because they depend
on who owns the project. `node scripts/preflight-release.mjs` refuses to release
until they are made, so run it at any point to see what is left.

## v0.1.0 release gate checklist

The [release-readiness report](../docs/release-readiness-2026-12-02.md) records the current evidence and accepted limits. Complete these gates in order before creating a release tag:

- [x] Clear the code and tool audit findings, run the local unit/package, MCP protocol, strict toolchain integration, lint, typecheck, build, preflight, dependency audit, npm tarball smoke and MCPB verification gates.
- [x] Meet the fixed performance thresholds for 59-tool registration, startup, tool calls, synthetic serial and telemetry throughput, memory, large results, concurrent calls and shutdown under load in the source, npm tarball and MCPB forms.
- [x] Push the candidate to `origin/main` (`68bac41`).
- [x] Make the repository public so the CI matrix can run without private-runner charges (completed 2026-12-03; prior runs were skipped).
- [ ] Run and require passing Linux, macOS, Windows, ARM and Node 22/24/26 CI matrix results on a new public commit.
- [ ] Verify physical flash and serial paths on each board claimed as tested for this release, or retain only the clearly marked historical hardware evidence.
- [ ] Confirm repository visibility, GitHub Actions, private vulnerability reporting, the `release` environment and reviewer, the `v*` tag ruleset, and Dependabot settings.
- [ ] Confirm npm package ownership/availability, perform first-publish bootstrap if needed, and configure Trusted Publishing for `release.yml`.
- [ ] Review the historical commit-identity preflight warning and final release notes, then tag the verified commit and monitor the release workflow, npm package, GitHub Release and MCP Registry listing.

`origin/main` already exists. The first-push history instructions below are historical guidance; do not rewrite or force-push an existing shared branch as a routine release step.

Steps marked `[R]` come from the npm, GitHub and MCP Registry documentation as
read in October 2026. They have never been run for this project, because nothing
has been published yet.

## Before the first push

FIRST-PUSH.md carried the ordered commands for push day; it now lists only the
steps still open. This section explains what they do.

**Decide what to do about the git history.** A push publishes every commit, not
just the latest files, and rewriting history after people have cloned it does
not recall anything. Preflight scans the history, merge commits included, and that
scan currently passes with one historical non-noreply identity warning. A `[scan]`
refusal means a scan could not run, which is never a pass.

It cannot see everything, because it only knows the names in git config and the
account on this machine. Pass any others in `EMBEDDED_MCP_PREFLIGHT_DENY`, separated
by commas. A finding names its commit, and the last line lists every commit a rewrite
has to cover. The scan reads every ref, so it only passes in a clone that holds nothing
but the branch being published.

Older first-push notes describe removing two Bluetooth headset model names from an
`arduino-cli` capture. The branch is already tracked by `origin/main`; review the
existing history and coordinate any rewrite with its users before changing it.

**The launcher's file mode** is already recorded as executable, and preflight refuses
it if that is lost. Windows cannot set it, so if a commit from there drops it:

```bash
git update-index --chmod=+x bin/embedded-mcp.js
```

**Fill in the owner.** Run this with the real GitHub user or organisation:

```bash
node scripts/set-owner.mjs Murugayesu
```

It checks the name, refuses a dirty tree, makes the changes below all together or
not at all, prints a summary, and runs preflight. It commits nothing. The values are
left out of the repository until then rather than guessed, because a wrong URL would
ship in the package and fail provenance. Preflight refuses anything still unfilled.

`package.json` gains:

```json
"repository": { "type": "git", "url": "git+https://github.com/Murugayesu/EmbeddedCP.git" },
"homepage": "https://github.com/Murugayesu/EmbeddedCP#readme",
"bugs": { "url": "https://github.com/Murugayesu/EmbeddedCP/issues" },
"mcpName": "io.github.Murugayesu/embedded-mcp",
```

`server.json`: `"name"` becomes `io.github.Murugayesu/embedded-mcp`, equal to that `mcpName`,
and it gains `"repository": { "url": "https://github.com/Murugayesu/EmbeddedCP", "source": "github" }`.

`packaging/mcpb/manifest.json` gains
`"repository": { "type": "git", "url": "https://github.com/Murugayesu/EmbeddedCP.git" }`
and `"support": "https://github.com/Murugayesu/EmbeddedCP/issues"`.

**At tag time, fold `[Unreleased]` into `[0.1.0]`** in `CHANGELOG.md`, with the tag's
date. The version stays `0.1.0`, because nothing has been published under it. The release
notes are taken from the section for the version being tagged, so anything left in
`[Unreleased]` would be missing from them. Step 12 of FIRST-PUSH.md does this.

## Set up the services

These are done once, by hand, on each website.

**GitHub** `[R]`:

Dependabot stays at `open-pull-requests-limit: 0` until the repository is public, because
each of its pull requests starts every CI job. On a free plan, steps 2 to 4 below only
work once the repository is public. [FIRST-PUSH.md](FIRST-PUSH.md)
puts them in that order.

1. Create the repository and push.
2. Turn on private vulnerability reporting under Settings, Advanced Security.
   `SECURITY.md` sends people there, and the link fails until this is on.
3. Create an environment named `release` under Settings, Environments, and add
   yourself as a required reviewer. `publish-npm`, `github-release` and
   `mcp-registry` all wait for it. See [Approvals](#approvals) for how many times
   you will be asked. Leave `Prevent self-reviews` off, or a sole maintainer cannot
   approve their own release.
4. **Required, not optional:** add a tag ruleset under Settings, Rules, Rulesets,
   targeting `v*`, with `Restrict creations`, `Restrict updates` and
   `Restrict deletions` on, and only the `Repository admin` role on the bypass list.
   That list takes roles, teams and apps rather than named people, so check that
   nobody else holds that role.

   This is what limits who can release, because nothing inside the workflow can.
   GitHub runs the workflow file from the tagged commit, and both the `environment:`
   key and the `check-tag` job live in that file. So anyone who can create a `v*` tag
   can point it at a commit whose copy has neither: no reviewer is asked and no
   check refuses it. GitHub's release API does not look at the environment, and the
   MCP Registry reads only the repository owner from its login token.

   GitHub has no rule that ties a tag to a branch, so the ruleset limits who can make
   a release tag, and not which commit it points at. Refusing a tag that is not on
   `main` stays the job of `check-tag`, which catches a mistake, not an attacker.

**npm** `[R]`: a brand-new package cannot use trusted publishing, because the
settings page that configures it belongs to a package that already exists. So:

1. Check that `embedded-mcp` is still unclaimed on npmjs.com before publishing.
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
   GitHub Actions, your owner, repository `EmbeddedCP`, workflow `release.yml`,
   environment `release`.
4. In that same form, **tick the option allowing `npm publish`.** Configurations
   created since September 2026 allow only `npm stage publish` by default, and
   `release.yml` runs `npm publish`, so it would otherwise be rejected.
5. Complete a publish through it within 2 days, or the configuration expires.

**MCP Registry** `[R]`: nothing to set up. The workflow logs in with GitHub OIDC,
which works for the `io.github.Murugayesu` namespace of the repository it runs in. The
`release` environment changes that token's subject, and the registry ignores the
subject, so the same login works.

## Every release

1. Set the same version in `package.json`, `server.json` (twice) and
   `packaging/mcpb/manifest.json`.
2. Move the `[Unreleased]` notes in `CHANGELOG.md` to a dated heading for that
   version. Those notes become the GitHub Release text.
3. Run `npm install --package-lock-only` so the lockfile has the new version.
4. Run the gates and preflight:

   ```bash
   npm run lint && npm run typecheck && npm run build && npm test && npm run test:mcp
   npm run audit && npm run smoke:tarball && npm run build:mcpb
   node scripts/preflight-release.mjs
   ```

5. Commit, then tag and push:

   ```bash
   git tag v1.2.3
   git push origin main v1.2.3
   ```

   The tag has to point at a commit on `main`, or the `check-tag` job stops the
   run before anything publishes.

6. Approve the `release` environment when GitHub asks, which it does twice. See
   [Approvals](#approvals).

A version with a hyphen, such as `1.2.3-rc.1`, publishes to the `next` dist-tag,
is marked as a prerelease on GitHub and is left out of the MCP Registry.

## Approvals

A release takes **two approvals**, and one approval does not cover all three jobs. `[R]`

1. The first releases `publish-npm`.
2. When that finishes, `github-release` and `mcp-registry` start waiting together,
   and the second releases both of them.

`publish-npm` has to finish first, because the MCP Registry reads the published
package, so the other two cannot wait alongside it. A prerelease skips `mcp-registry`
and still takes two. One person can give both, and either of them can be refused.
After the first, the version is on npm whatever happens next, so refusing the second
leaves it there with no GitHub Release and no registry entry.

GitHub's documentation does not say how approvals work across jobs that share an
environment. This comes from what other users report: an approval covers the jobs
waiting at that moment, and a job that starts waiting later asks again. Check it on
the first real release, and correct this section if it differs.

## When a release fails

Re-run the failed jobs. The npm and GitHub Release steps both notice work that is
already done, so a re-run is safe. A re-run of `publish-npm` also attests the bundle
again, which only adds a second attestation. Each re-run job that uses the `release`
environment waits for approval again `[R]`. A version that reached npm cannot be published
again with different content: fix forward with a new patch version.

If `check-tag` refused the tag, nothing was published, and its error says what to
do. When `main` just had not caught up, push `main` and re-run the failed jobs. When
`main` will never hold that commit, as after a squash or rebase merge, delete the
tag, then tag the commit on `main` and push that tag.

## What a tag does

| Job | Permissions | Waits for approval | Does |
| --- | --- | --- | --- |
| `check-tag` | `contents: read` | No | Refuses a tag not on `main`, and decides whether it is a prerelease |
| `gates` | `contents: read` | No | Runs all of `ci.yml` |
| `package` | `contents: read` | No | `npm pack`, preflight, installs the tarball, builds the MCPB and `SHA256SUMS` |
| `publish-npm` | `id-token: write`, `attestations: write` | Yes | Attests the `.mcpb`, then publishes that exact tarball with provenance |
| `github-release` | `contents: write` | Yes | Creates the release and attaches the `.mcpb` and `SHA256SUMS` |
| `mcp-registry` | `id-token: write` | Yes | Publishes `server.json`, except for a prerelease |

## Checking a downloaded bundle

Every GitHub Release has `SHA256SUMS` beside the `.mcpb`. Save both into one folder
and run this there. On a Mac, `shasum -a 256 -c SHA256SUMS` does the same.

```bash
sha256sum -c SHA256SUMS
```

That proves the download is intact. It does not prove where the file came from,
because anyone who could replace the bundle could replace the checksum too. The
attestation does that, and it needs the GitHub CLI:

```bash
gh attestation verify embedded-mcp-1.2.3.mcpb --repo Murugayesu/EmbeddedCP
```

Attestations `[R]` need a public repository on the Free, Pro and Team plans, and on a
private one they need GitHub Enterprise Cloud. That does not limit this project,
because a release only happens after the repository is public.

## The MCPB bundle in the registry

`server.json` lists the npm package only. The registry can also list the bundle,
as a `registryType: "mcpb"` entry with the GitHub Release URL as `identifier` and
a `fileSha256`. `scripts/build-mcpb.mjs` prints that hash and writes it to
`SHA256SUMS`. Add that entry once the first GitHub Release URL exists.
