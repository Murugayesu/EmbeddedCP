# First push - the steps that are still open

> **Steps 0-8 are done and are not repeated here: owner set, repository created,
> `main` pushed, CI first ran green (run #22 on `776ef09`, 73/73), and the repository
> went public on 2026-12-21. The full original procedure - the history rewrite, the
> cost tables, the push-day choreography - is preserved in git history
> (`git log --follow -- .github/FIRST-PUSH.md`) and summarised in
> [docs/development/handoff.md](../docs/development/handoff.md). What follows is only
> what remains, plus the failure-triage table kept from step 7 because it still applies.

## 9. Turn on what needs a public repository **[R]**

None of these three can be set on a private repository on a free plan, which is why
they come now. Private vulnerability reporting needs a public repository on every plan.
Do it first, because `SECURITY.md` points there and the link fails until it is on.

```bash
gh api -X PUT repos/Murugayesu/EmbeddedCP/private-vulnerability-reporting
gh api repos/Murugayesu/EmbeddedCP/private-vulnerability-reporting
```

The second command must print `{"enabled":true}`.

Then, in Settings, follow the GitHub list in
[RELEASING.md](RELEASING.md#set-up-the-services):

- Create the `release` environment with yourself as required reviewer. Leave
  `Prevent self-reviews` off, or nobody can approve your own release.
- Add the `v*` tag ruleset.

## 10. Let Dependabot open pull requests, and run the matrix for free **[R]**

`dependabot.yml` holds `open-pull-requests-limit: 0` until now, so version updates opened
nothing while each run was billed. Security updates are separate: if you enabled them, they
still open pull requests. This removes the limit from both entries. The edit itself is **run** on
macOS. The push starts the first run on public runners, which covers any cell the
allowance did not reach.

```bash
perl -i -ne 'print unless /open-pull-requests-limit: 0|FIRST-PUSH\.md$/' .github/dependabot.yml &&
  git commit -am "Let Dependabot open pull requests now the repository is public" &&
  git push origin main
```

Watch it as in step 6, and handle failures as in step 7. Dependabot's pull requests
arrive after this, and each one runs the matrix, now free.

## 11. Record what really happened **[R]**

Change `No workflow has run yet` in `CONTRIBUTING.md`, and remove an `[R]` from
`ci.yml` only for what a run actually showed. Commit that on `main`.

## 12. Before the first tag: fold the changelog **[R]**

Do this on the day of the tag. Nothing has been published, so the version stays `0.1.0`,
and the release notes come from that section, so anything left in `[Unreleased]` would
be missing from them. Move every entry from `[Unreleased]` into `[0.1.0]` in
`CHANGELOG.md`, leave `[Unreleased]` empty, change the date on `[0.1.0]` to today, and
remove any line in that section the work has made untrue. Then:

```bash
npm run preflight && git commit -am "Fold the unreleased notes into 0.1.0" && git push origin main
```


## Appendix: when a CI cell fails (kept from step 7)

**Find the log.** The first column is the job ID. Use that one, not the number in the
job's web address.

```bash
gh run view "$RUN_ID" --json jobs --jq '.jobs[] | select(.conclusion == "failure") | [.databaseId, .name] | @tsv'
```

Put that ID in place of the number here:

```bash
gh run view --job 1234567890 --log-failed
```

**Decide what kind of failure it is.**

| Clue | Likely cause | Action |
| --- | --- | --- |
| A download, `npm ci`, checkout or setup step failed with a timeout, connection reset or 5xx | Environment | Rerun once |
| The runner was lost, or the log stops with no error | Environment | Rerun once |
| The same step fails the same way after a rerun | Real, whatever it looks like | Fix it |
| A test assertion, or a type error | Real | Fix it |
| The same failure on every Node version of one OS | Real, and specific to that OS | Fix it |
| It passes on a rerun with no change | A flaky test, so still a bug | Record it |

**Rerun failed jobs only,** once the run has finished. Other jobs keep their results.

```bash
gh run rerun "$RUN_ID" --failed
gh run watch "$RUN_ID" --compact --exit-status --interval 30
```

**Fix with a normal commit on `main`.** Do not amend or force-push. The push starts a
new full run and cancels any run in progress, so get a new `RUN_ID` from step 6. While
private, put all the fixes you can into one push, because each push costs a full run.

```bash
npm run lint && npm run typecheck && npm run build && npm test && npm run test:mcp &&
  git commit -am "Describe the fix" && git push origin main
```

If the allowance has gone, fixes cannot be tested privately until it resets or you pay.
Going public makes the runs free, but failed runs are then visible.

**Some cells may need a decision, not a retry.** These are the known risks, and a rerun
will not change them:

| Cells | Risk | Look at |
| --- | --- | --- |
| All 15 `integration-arduino` | `arduino/setup-arduino-cli` declares node20, which has left the runners. The runner should move it to Node 24, but that is unproven | The action's own step |
| Node 26, and all of `windows-11-arm` | `serialport` may have no prebuilt binary | `Verify the native serial binding loads` in `unit` |
| All of `windows-11-arm` and `macos-26-intel` | Nothing has ever run on them | Any step |

**Never weaken a test, add `continue-on-error` or drop a cell just to get green.** If a
cell has to go, record why in `docs/decisions.md`: what failed, what was tried, and what
would bring it back. Then make the README and `docs/platforms/` say the same thing. A
cell that did not run is "not run", never "passed".


## What is still undone

Going public releases nothing. There is no npm package, tag, GitHub Release or MCP
Registry entry yet. The first npm publish and the first tag live in
[RELEASING.md](RELEASING.md): the npm part of
[Set up the services](RELEASING.md#set-up-the-services), then
[Every release](RELEASING.md#every-release).

## Sources

Read on 1 November 2026.

- Runners, private and public: <https://docs.github.com/en/actions/reference/runners/github-hosted-runners>
- Arm64 on private repositories: <https://github.blog/changelog/2026-01-29-arm64-standard-runners-are-now-available-in-private-repositories/>
- Billing and allowance: <https://docs.github.com/en/billing/concepts/product-billing/github-actions>
- Concurrency: <https://docs.github.com/en/actions/reference/limits>
- Environments: <https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments>
- Rulesets: <https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository>
- Dependabot: <https://docs.github.com/en/code-security/dependabot/dependabot-version-updates/configuring-dependabot-version-updates>
- Going public: <https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/managing-repository-settings/setting-repository-visibility>
- npm and private repositories: <https://docs.npmjs.com/trusted-publishers>
- GitHub CLI: <https://cli.github.com/manual/>
