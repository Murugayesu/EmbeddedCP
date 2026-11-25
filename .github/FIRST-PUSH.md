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

## Read this first: CI waits until the repository is public

Every job in `ci.yml` carries `if: ${{ !github.event.repository.private }}`, so while
the repository is private each job is skipped, which costs nothing. Private runs are
paid for and public runs on standard runners are free, and the owner chose to find
cross-OS failures in public rather than pay. **The first real run is the push in
step 10.** Until then, steps 6 and 7 show skipped jobs, and the gates you run yourself
in step 2 are the only check.

To run CI privately anyway, delete those six `if:` lines first, then budget for it
with the figures below. All six runner labels work on a private repository.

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

What this means if you do run CI privately:

- **Plan for one full run.** Do not wait for an all-green run: the allowance can run
  out first, and the rest then runs after going public, for free.
- Every push to `main` is another full run. `gh run rerun --failed` pays only for the
  jobs it repeats.
- At most 20 jobs run at once, and at most 5 of those on macOS, so a long list of
  queued jobs is normal. Expect roughly 30 to 60 minutes (also a guess).
- Private Linux and Windows machines have 2 CPUs and public ones have 4, so a timing
  problem can show up on one and not the other.
- **Do not push a `v*` tag until steps 9 and 12 are done.** npm rejects provenance from a
  private repository, and `release.yml` always asks for it.

## Before you start

Run this in the main checkout, on `release/v0.1.0`, with every other session stopped. Use
one terminal throughout, because later steps reuse shell variables. **run** on macOS.

```bash
git switch release/v0.1.0
git status --short
git config user.email
test -f scripts/set-owner.mjs && test -f .github/FIRST-PUSH.md && echo ready
```

`git status --short` must print nothing. The email must be a GitHub noreply address,
because the commits below get published. The last line must print `ready`.

## 0. Rewrite the history, then run preflight

Two Bluetooth headset model names from a real `arduino-cli` capture are gone from the
current tree and still in older commits. A push publishes every commit, and a later
rewrite recalls nothing, so they come out now. They are product names, not a person's.

This happens in a new clone, because the history scan reads every ref, and this
repository's other branches keep the old commits. **From here on you work in that clone,
and everything is pushed from it. Never push from the old checkout: that would publish
the old history.**

**run** on macOS: this step and steps 1 to 3 were pasted from this file, on a copy of a
66-commit branch. The rewrite took 3 seconds, left the final tree identical and left only
noreply identities.

The clone does not inherit this repository's git identity, so a commit made there would
use your global one, which may be a personal address. Those lines copy it across. The
bundle holds the old history and stays private: keep it out of every repository.

```bash
ORIGIN="$PWD"
git bundle create ../embedded-mcp-before-rewrite.bundle --all
git clone --no-local --single-branch --no-tags --branch release/v0.1.0 . ../embedded-mcp-publish
cd ../embedded-mcp-publish
git remote remove origin
git config user.name "$(git -C "$ORIGIN" config user.name)"
git config user.email "$(git -C "$ORIGIN" config user.email)"
git config user.email
```

The last line must print the noreply address again.

This reads the names into a variable, so they never appear in this file, then replaces
every old copy of the capture with the clean one. The first command must print `2`.

```bash
export F=arduino-cli/1.5.1/darwin/board-list-no-board.json
OLD=$(git log --format=%h --diff-filter=A -- "fixtures/$F" | tail -1)
NAMES=$(git show "$OLD:fixtures/$F" | grep -o 'cu\.[A-Za-z0-9]*' | sed 's/^cu\.//' | grep -v -E '^(Bluetooth|debug)$' | sort -u | paste -sd, -)
echo "$NAMES" | tr ',' '\n' | wc -l
export BLOB=$(git hash-object -w "test/fixtures/$F")
```

```bash
FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch --index-filter 'for f in "fixtures/$F" "test/fixtures/$F"; do if git ls-files --error-unmatch "$f" >/dev/null 2>&1; then git update-index --cacheinfo 100644,"$BLOB","$f"; fi; done' -- --all
git for-each-ref --format='delete %(refname)' refs/original | git update-ref --stdin
git for-each-ref --format='%(refname)'
```

The last line must print one branch and nothing else. Now run the gate, adding your own
name and email, because preflight only knows git config and this machine's account name.

```bash
EMBEDDED_MCP_PREFLIGHT_DENY="$NAMES,Your Name,you@example.com" npm run preflight
```

It must refuse the four owner items and report no `[leak]` line. A finding names its
commit, and the last `[leak]` line lists every commit still to rewrite. Each word of five
letters or more in a name is searched for on its own, so a name that is also an everyday
word will match ordinary text: read what those findings point at before believing them.

Then install the dependencies for the gates:

```bash
npm ci
```

## 1. Set the owner

Type your GitHub user or organisation in place of the placeholder, without the angle
brackets. This also rewrites this file, so every later command becomes concrete. If the
repository is not called `embedded-mcp`, add `--repo <name>`: every address then names
it, and the npm package and the MCP Registry name stay `embedded-mcp`.

```bash
node scripts/set-owner.mjs Murugayesu && git commit -am "Set the GitHub owner"
git show --stat
```

A login that is also your first name is left out of the identity scan by design: it is
in every address of the project, so it is public anyway. Your full email is still looked
for, and so is any other name.

It must end with `Nothing is still refused.` before the commit. It commits nothing by
itself, which is why the commit is here, and the `&&` skips it if anything was refused.
In that case `git restore .` undoes the changes.

**run** on macOS, with a made-up owner, including the commit.

## 2. Run the gates

These are the same gates on the final tree, plus the release check, which must now
pass with nothing refused.

```bash
npm run lint && npm run typecheck && npm run build && npm test && npm run test:mcp
npm run preflight
```

**run** on macOS, after step 1: the gates passed, and preflight passed with nothing
refused and no warnings.

## 3. Make it main

`main` in the old checkout is an ancestor of `release/v0.1.0`, and in this clone the
rewritten branch is all there is, so it simply takes the name. **run** on macOS.

```bash
git branch -M main
git status -sb
```

## 4. Create the private repository **[R]**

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
gh repo create Murugayesu/EmbeddedCP --private --source=. --remote=origin
git remote -v
```

Do not add `--push` to `gh repo create`: step 5 pushes the one branch by name.

If the private, empty repository already exists, add it as the remote instead, and check
it is still empty: `git ls-remote` must print nothing.

```bash
git remote add origin https://github.com/Murugayesu/EmbeddedCP.git
git ls-remote origin
```

## 5. Push main **[R]**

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

## 6. Watch the first CI run **[R]**

While the repository is private, every job of this run is skipped (see
[Read this first](#read-this-first-ci-waits-until-the-repository-is-public)), and that
is the expected result: check it is skipped rather than failed, then go to step 8. The
commands below and step 7 apply from step 10 on, or here if you removed the `if:` lines.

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
| Failed, with steps in the log | The job really ran | Step 7 |
| Failed at once, no steps, a note about a spending limit or payments | The allowance has run out (reported by other users, not seen here) | Do not rerun. It runs in step 10 |
| Queued for hours while nothing else moves | Not expected: all six labels are documented for private use. Users report that a job with an unserved label waits rather than fails | `gh run cancel "$RUN_ID"`, which stops the whole run |

`gh run cancel` has no per-job option. If you want to keep some allowance back, you can
use it once Linux and Windows have finished, and the macOS cells will run in step 10.

## 7. When a cell fails **[R]**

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

## 8. Flip to public **[R]**

Go public when every job has either passed, failed with a decision recorded in step 7,
or never started because the allowance ran out. With CI skipped while private, that means
when step 2's gates have passed on every OS you can reach; the first CI results will then
be public.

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
gh repo edit Murugayesu/EmbeddedCP --visibility public --accept-visibility-change-consequences
gh repo view Murugayesu/EmbeddedCP --json visibility --jq .visibility
```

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
