# First push

The commands for putting embedded-mcp on GitHub, in order, once.
[RELEASING.md](RELEASING.md) explains the reasons. This file is what to type.

Each step carries a mark:

- **run**: this command has worked somewhere, and the step says where.
- **[R]**: read, not run. It comes from documentation and has not been seen working here.

Nothing in CI has ever run, so nothing below is a CI result. Prices and limits were
read on 1 November 2026, and they change: see [Sources](#sources).

Paste one code block at a time, and read its result before the next. The blocks hold
no comments, because an interactive zsh does not treat `#` as one. If a command still
shows an angle-bracket placeholder after step 1, that step did not finish.

## Read this first: the private stage has a budget

All six runner labels work on a private repository, so the whole matrix can start
there. Private runs are paid for, though, and public runs are free.

- A free account or organisation gets **$12 of Actions compute a month**, shared with
  anything else it runs privately. With no payment method on file, usage is blocked
  once that is spent. Check what is left at <https://github.com/settings/billing>.
- With a payment method, set an Actions budget first (Billing, Budgets and alerts),
  or the overrun is billed. On a personal account a budget is a hard stop.
- **One full run is estimated at $8 to $14, so it may use the whole month's allowance.**
  It is 71 jobs, and macOS costs about ten times what Linux does.

| Runner | Jobs | Minutes at timeout | Rate per minute | Cost at timeout |
| --- | --- | --- | --- | --- |
| Linux x64 | 14 | 290 | $0.006 | $1.74 |
| Linux arm64 | 12 | 270 | $0.005 | $1.35 |
| Windows x64 | 12 | 270 | $0.010 | $2.70 |
| Windows arm64 | 9 | 180 | $0.010 | $1.80 |
| macOS, both labels | 24 | 540 | $0.062 | $33.48 |
| **All** | **71** | **1,570** | | **$41.07** |

The table is a ceiling: every job hitting its `timeout-minutes`. The estimate assumes
jobs take 20% to 35% of that, or 310 to 550 minutes. That share is a guess, because no
job has ever run.

What this means for push day:

- **Plan for one full run while private.** Do not wait for an all-green run: the
  allowance can run out first, and the rest then runs after going public, for free.
- Every push to `main` is another full run. `gh run rerun --failed` pays only for the
  jobs it repeats.
- At most 20 jobs run at once, and at most 5 of those on macOS, so a long list of
  queued jobs is normal. Expect roughly 30 to 60 minutes (also a guess).
- Private Linux and Windows machines have 2 CPUs and public ones have 4, so a timing
  problem can show up on one and not the other.
- **Do not push a `v*` tag until step 12 is done.** npm rejects provenance from a
  private repository, and `release.yml` always asks for it.

## Before you start **[R]**

Use the main checkout, on `release/v0.1.0`, and one terminal throughout, because later
steps reuse a shell variable.

```bash
git switch release/v0.1.0
git status --short
git config user.email
test -f scripts/set-owner.mjs && test -f .github/FIRST-PUSH.md && echo ready
```

`git status --short` must print nothing, because step 1 refuses a dirty tree. The email
must be a GitHub noreply address, because the commits below get published. The last
line must print `ready`.

Then scan for your own name and email. Preflight only knows git config and this
machine's account name, so this list is how it learns to look for them.

```bash
EMBEDDED_MCP_PREFLIGHT_DENY='Your Name,you@example.com' npm run preflight
```

It must refuse the four owner items and report no `[leak]` line. **run** on macOS, with
and without a list, with that result.

This scan belongs here and not after step 1. An email adds its first part to the list,
and that is often your GitHub login, so after step 1 it would flag every address
set-owner wrote.

## 1. Set the owner

Type your GitHub user or organisation in place of the placeholder, without the angle
brackets. This also rewrites this file, so every later command becomes concrete.

```bash
node scripts/set-owner.mjs <owner> && git commit -am "Set the GitHub owner"
git show --stat
```

It must end with `Nothing is still refused.` before the commit. It commits nothing by
itself, which is why the commit is here, and the `&&` skips it if anything was refused.
In that case `git restore .` undoes the changes.

**run** on macOS, with a made-up owner, on a full copy of this tree in a new repository.
The commit in that block is **[R]**.

## 2. Pause Dependabot **[R]**

Dependabot starts when `dependabot.yml` first reaches GitHub, and each pull request it
opens starts all 71 jobs. A few of those would spend the allowance before you have read
the first run. Step 12 puts the file back.

```bash
git mv .github/dependabot.yml .github/dependabot.yml.paused &&
  git commit -m "Pause Dependabot until the repository is public"
```

## 3. Run the gates

These are the same gates on the final tree, plus the release check, which must now
pass with nothing refused.

```bash
npm run lint && npm run typecheck && npm run build && npm test && npm run test:mcp
npm run preflight
```

**run** on macOS, on that same copy after step 1: the gates passed, and preflight passed
with nothing refused and no warnings.

## 4. Fast-forward main **[R]**

`main` is not checked out anywhere and is an ancestor of the release branch, so this
moves it forward, and refuses if it cannot. Later fixes land on `main`, so stay there.

```bash
git fetch . release/v0.1.0:main && git switch main
git rev-parse HEAD release/v0.1.0
```

The last command must print the same hash twice.

## 5. Decide about the history

**This is your decision, and it has to be made before step 7.** A push publishes every
commit, and a later rewrite recalls nothing, because clones and forks keep what they
already have.

What stays public if you keep the history: two Bluetooth headset model names, in a real
`arduino-cli` capture. They are product model names, not a person's name, so the
sensitivity is low. They are gone from the current tree, but every older commit still
has them, at `fixtures/arduino-cli/1.5.1/darwin/board-list-no-board.json` first and at
the same path under `test/` later.

To see them (**run**, on macOS):

```bash
git show 6ffe3bd:fixtures/arduino-cli/1.5.1/darwin/board-list-no-board.json
```

- **Keep them:** go to step 6.
- **Remove them:** rewrite now, with `git filter-repo` covering both paths or with a
  fresh root commit made from the finished tree. Both change every commit hash. Work in
  a separate clone, because `git filter-repo` refuses anything but a fresh one and your
  other branches stay safe. Run `npm run preflight` there, then do the remaining steps
  from that clone. **[R]**

```bash
git clone --no-local --single-branch --branch main . ../embedded-mcp-publish
```

## 6. Create the private repository **[R]**

Install the GitHub CLI and log in. On Windows the install is
`winget install --id GitHub.cli --source winget`. Login asks questions, so nothing
else goes in this block. Answer yes if asked to authenticate Git with your GitHub
credentials.

```bash
brew install gh
gh auth login --web --git-protocol https --scopes workflow
```

Then create the repository. `gh auth status` must list the `workflow` scope, because a
push that contains workflow files needs it.

```bash
gh auth status
gh repo create <owner>/embedded-mcp --private --source=. --remote=origin
git remote -v
```

Do not add `--push` to `gh repo create`: this repository has local branches that must
stay local, and step 7 pushes one branch by name.

## 7. Push main **[R]**

```bash
git push -u origin main
git ls-remote origin
```

`git ls-remote` must show `HEAD` and `refs/heads/main`, and nothing else. Never use
`--all`, `--mirror` or `--tags` here.

If the push is refused over the `workflow` scope, run this and push again:

```bash
gh auth refresh --scopes workflow
gh auth setup-git
```

## 8. Watch the first CI run **[R]**

Give GitHub a few seconds to register the run, then:

```bash
RUN_ID=$(gh run list --workflow ci.yml --branch main --limit 1 --json databaseId --jq '.[0].databaseId')
gh run view "$RUN_ID" --web
gh run watch "$RUN_ID" --compact --exit-status --interval 30
```

Do not push to `main` during the run: `cancel-in-progress` is on, so a push cancels it
and starts a new full run.

To list every job that has not passed, at any time:

```bash
gh run view "$RUN_ID" --json jobs --jq '.jobs[] | select(.conclusion != "success") | [.status, .conclusion, .name] | @tsv'
```

| What you see | What it means | What to do |
| --- | --- | --- |
| Queued | Waiting for a free slot (20 jobs, 5 on macOS) | Wait |
| Failed, with steps in the log | The job really ran | Step 9 |
| Failed at once, no steps, a note about a spending limit or payments | The allowance has run out (reported by other users, not seen here) | Do not rerun. It runs in step 12 |
| Queued for hours while nothing else moves | Not expected: all six labels are documented for private use. Users report that a job with an unserved label waits rather than fails | `gh run cancel "$RUN_ID"`, which stops the whole run |

`gh run cancel` has no per-job option. If you want to keep some allowance back, you can
use it once Linux and Windows have finished, and the macOS cells will run in step 12.

## 9. When a cell fails **[R]**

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
new full run and cancels any run in progress, so get a new `RUN_ID` from step 8. While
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

## 10. Flip to public **[R]**

Go public when every job has either passed, failed with a decision recorded in step 9,
or never started because the allowance ran out.

**What this exposes:**

- Every commit on `main`, with its full contents.
- All Actions history and logs, including failed runs from the private stage. To remove
  a run first, use `gh run delete "$RUN_ID"`.
- Your activity, in public feeds.

**It can be reversed in Settings, but it cannot be recalled.** Anything cloned or forked
stays out there, public forks stay public if you go private again, and stars are erased
each time visibility changes.

Check first. This must still show only `HEAD` and `refs/heads/main`:

```bash
git ls-remote origin
```

Then flip. The last line must print `PUBLIC`.

```bash
gh repo edit <owner>/embedded-mcp --visibility public --accept-visibility-change-consequences
gh repo view <owner>/embedded-mcp --json visibility --jq .visibility
```

## 11. Turn on what needs a public repository **[R]**

None of these three can be set on a private repository on a free plan, which is why
they come now. Private vulnerability reporting needs a public repository on every plan.
Do it first, because `SECURITY.md` points there and the link fails until it is on.

```bash
gh api -X PUT repos/<owner>/embedded-mcp/private-vulnerability-reporting
gh api repos/<owner>/embedded-mcp/private-vulnerability-reporting
```

The second command must print `{"enabled":true}`.

Then, in Settings, follow the GitHub list in
[RELEASING.md](RELEASING.md#set-up-the-services):

- Create the `release` environment with yourself as required reviewer. Leave
  `Prevent self-reviews` off, or nobody can approve your own release.
- Add the `v*` tag ruleset.

## 12. Restore Dependabot and run the matrix for free **[R]**

This push starts the first run on public runners, which covers any cell the allowance
did not reach.

```bash
git mv .github/dependabot.yml.paused .github/dependabot.yml &&
  git commit -m "Restore Dependabot now the repository is public" &&
  git push origin main
```

Watch it as in step 8, and handle failures as in step 9. Dependabot's pull requests
arrive after this, and each one runs the matrix, now free.

## 13. Record what really happened **[R]**

Change `No workflow has run yet` in `CONTRIBUTING.md`, and remove an `[R]` from
`ci.yml` only for what a run actually showed. Commit that on `main`.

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
