# Runs

A run is one issue's trip through the [pipeline](pipeline.md).
This page covers how runs start, how the worker picks them, what to do when one stops for you, and how they are cleaned up.
The commands are in [Using the factory](usage.md#run-an-issue).

## Naming a run

Commands such as `factory approve <run>` and `factory show <run>` take `<run>` as one of:

- a run id: the issue number, a slug of its title and a short random part, e.g. `49-shorter-builder-summaries-one-dfc238`;
  - runs created before this used `run-49-dfc23835`;
- a unique prefix of one;
- an issue number (`12`), for that issue's latest run.
  - `#12` works too, but PowerShell reads `#` as the start of a comment, so quote it there (`'#12'`).

## Starting a run

- `factory run <n>` is enough for a brand-new issue.
- Running it is your decision to work on it.
- If the issue isn't queued yet, it is fetched fresh from GitHub and queued, the same as `factory queue <n>`.
- Closed issues are refused.
- An issue by an author outside `trust.authors` still waits for you at triage (see [Trusted authors](trust.md#trusted-authors)).

## Several runs at once

- Give several numbers to run them side by side in one terminal.
- Each output line is prefixed with its issue, e.g. `[#12]`, `[#15]`.
- At most `concurrency.max_runs` (default 2) run at once. The rest wait their turn.
- An issue that can't start (closed, not on GitHub) is skipped.
  The others still run, and the command exits non-zero.
- Once your usage limit is hit, issues not started yet are left for later (see [The usage limit](#the-usage-limit)).
- Ctrl+C stops all of them.

## Check slots

- The quality gate's checks of different runs take turns across the whole machine, so two test suites don't slow each other into timeouts.
- That holds for every factory process on the machine: `factory serve` (and the runs it drives in child processes), `factory work` and `factory run`.
- By default one run at a time runs its checks.
  `check_slots` in the machine's `machine.json` allows more (see [Configuration: This machine](configuration.md#this-machine)).
- This is separate from `concurrency.max_runs` and `--max-runs`, which limit runs per project, not checks per machine.
- A run waiting for a slot says "waiting for a check slot" in `factory status`, in `factory run`'s output and in the web app's Runs and run detail.
- The merge stage's run of the checks after merging the default branch waits for a slot the same way.
- Each slot is a file in `check-slots/` in the factory's data folder (see [Stopping](#stopping)).
  - Its holder renews it while the checks run.
  - A holder that was killed frees its slot as soon as its process is seen to be gone, or within a minute at most.
  - No cleanup by hand is needed.
- Cancelling or stopping a run stops its wait at once.
- Not done yet:
  - A run waiting for its checks, or running them, still takes one of its project's run slots, so it can keep another run's agents from starting.
  - Starting the app for screenshots and videos (see [Capture](capture.md)) doesn't take a check slot.

## Merging one at a time

- Runs of the same project merge one at a time; runs of different projects don't wait for each other.
- A run takes its project's turn before it merges the default branch into its branch.
  It keeps the turn until it has merged, went back to the builder, stopped for you, or was cancelled or paused.
- So the next run's re-sync always includes what the one before it merged.
- The run that reached the merge stage first goes first.
  One you approve at the merge gate counts from your approval.
- A run waiting at the merge gate for you doesn't hold the turn.
- A run waiting for its turn says "waiting to merge after #12", naming the issue right before it.
  It shows in `factory status`, `factory show`, `factory run`'s output and the web app's Runs and run detail.
- This holds for every factory process on the machine (`factory serve`, `factory work` and `factory run`), and for two clones of one GitHub repository.
  Two machines working on one repo don't see each other's turns.
- The turn is a file in `merge-slots/` in the factory's data folder (see [Stopping](#stopping)).
  A run whose process was killed frees it as soon as the next run looks, or 15 minutes later at most when Windows gave its process id to another program; no cleanup by hand is needed.
- A run that lost its turn while it worked (the machine slept, say) does not merge: it waits for its turn and re-syncs again.
- A PR you merge on GitHub yourself does not wait for the turn.
  Let branch protection require up-to-date branches to have that caught too.
- Not done yet: a run waiting for its turn still takes one of its project's run slots.

## Working through the queue

`factory work` (and `factory serve`, which runs the same worker) keeps going until you stop it.

- `factory work` works on the project of the folder it is started in, a run's worktree included.
  `factory work --all` and `factory serve` work on every project in the project list.
- It runs in the foreground and prints each run's progress prefixed with `[project#issue]`.
- Every few seconds it picks work from those projects (see `factory projects` for the list).
- It picks in this order:
  1. **Stopped runs first.** A run in a working stage whose issue is still queued, and that nobody is working on, is continued where it stopped.
  2. **Then queued issues**, by priority and then in the order they were queued (see [Priority and dependencies](#priority-and-dependencies)).
- Stopped runs are:
  - a run whose worker was killed: another worker picks it up 15 minutes later, once the old one's claim on it (its lease) expires;
  - a run interrupted with Ctrl+C or `factory stop --now`;
  - a run stopped by the usage limit.
- A run started with `--unsafe` is left for you to continue with `factory run`.
- A paused run is left alone until it is unpaused (see [Pausing a run](#pausing-a-run)).
- Runs waiting for you (`needs_human`) or for the issue's author (`needs_info`) are never picked up.
- The worker sends a `needs_info` run back to triage only when the issue gets an answer on GitHub (see [Syncing with GitHub](#syncing-with-github)).
- To keep the worker off a run, pause it, unqueue its issue or cancel the run.
- Each issue is fetched from GitHub just before its run starts or continues, and work on one closed there stops.
- An issue starts once per time it is queued.
  After its run failed, was rejected or cancelled, the worker leaves it alone.
  To try it again, `factory unqueue` and `factory queue` it, or `factory run` it.
- Runs are driven exactly as with `factory run`: the same gates, [hard rules](pipeline.md#hard-rules) and trusted authors.
- The worker never lifts hard rules (no `--unsafe`).

### Syncing with GitHub

- Every `github.poll_interval_sec` (default 120 seconds), per project, the worker does what `factory sync` and `factory status` do.
  It syncs the issues, then finishes runs whose PR was merged or closed, or whose issue was closed, on GitHub, and cleans up their worktrees.
  The interval is read from the config on the default branch.
- It also reads each open issue's parent and sub-issues, as set on GitHub, for issues in the same repository.
  If GitHub can't be read, it says so and keeps what it knew.
- New and closed issues show in `factory issues` and the web app's Backlog within one interval.
- It then looks at each run waiting for answers (`needs_info`) whose issue is open and queued.
  A comment posted on the issue after the questions sends the run back to triage, if its author is the issue's author or a [trusted author](trust.md#trusted-authors).
  Anyone else's comment changes nothing.
- The factory's own comments never count, even when it posts from a trusted account: they carry its hidden marker.
- Triage reads the issue's description, not its comments, so the answers are added to the description under `## Answers` first, as the web app's **Answer** does.
  Mentions in them are quoted, so nobody is notified.
  Each round's answers carry a hidden marker for that round of questions, so a retry never adds them twice, while a later round's answers are always added.
- A run started with `--unsafe`, or whose issue is not queued, is left waiting for you.
- A sync that fails (network, rate limit, no GitHub repository) is said once and tried again next interval; it never stops the worker.
- It keeps syncing while the usage limit pauses the runs, and stops syncing once the worker is stopping.
- `factory work` prints a line only when something changed: new or closed issues, finished runs, or a run sent back to triage.

### Priority and dependencies

- An issue's priority comes from its labels: `p0` to `p3`, or `priority:urgent`, `priority:high`, `priority:medium` and `priority:low` for the same four.
  With several, the most urgent one counts.
- `factory queue 12 --priority p1`, or the priority control in the web app's Backlog, sets it by hand.
  That beats the labels, until `--priority label` (the control's first choice) goes by them again.
- `p0` starts first; an issue with any priority starts before one with none.
  This holds across projects too.
- Labels only order the issues you queued; they never queue one.
- A priority never stops a run that is going on to make room.
- A queued issue doesn't start while an issue it depends on is open.
  Both of these count:
  - GitHub's own "blocked by" links;
  - a `Depends on: #12, #15` line in the issue's text, which the issue writer adds to sub-issues.
    The number may be a pull request's.
    Put them all on one line that starts with `Depends on:`; at most 50, and only this repository's.
    A number GitHub doesn't have (a typo, a deleted issue) blocks nothing.
- An issue closed as completed, or a merged pull request, no longer blocks.
- One closed as not planned or duplicate, or a pull request closed without merging, keeps the issue waiting: what it needs was never built.
  Remove the link or the line to let it start.
- The worker reads this at every sync, once a run it drove is merged, and again right before it starts an issue.
- An issue GitHub won't say everything about (a blocker your login can't see) doesn't start, and the worker says why; the other issues go on.
- `factory run 12` starts an issue whatever it depends on.
- `factory status`, `factory issues`, `factory work` and the Backlog say what an issue waits on: "waiting on #12".
- Two issues that depend on each other both wait; the text names them.

### Epics

An epic is an issue with sub-issues on GitHub.
The factory builds the sub-issues, never the epic itself.

- `factory queue 20`, or **Queue all** in the web app, queues the epic's open sub-issues.
  Epics inside it are followed down the same way.
  If one of the sub-issues can't be read from GitHub, nothing is queued.
- The epic is tracked, not queued: `factory status`, `factory issues` and the Backlog say "tracking 4 sub-issues", which counts its own open ones.
- The sub-issues start in the order GitHub lists them, unless a priority or a dependency says otherwise ([Priority and dependencies](#priority-and-dependencies)).
- Each has its own run, with its own triage, trust check and gates.
- A sub-issue that is queued already, or has a run going on, is left as it is.
- A sub-issue added later isn't queued by itself: queue the epic again.
- `factory unqueue 20` takes off the sub-issues the epic queued.
  One you queued yourself stays, as does one with a run going on.
- A priority set by hand on a queued epic is set on the sub-issues it queued too.
  The epic's labels don't count for them.
- `factory run 20` queues them, runs those that can start now, continues runs that were stopped and says what holds the others.
- One whose run failed isn't tried again by itself: `factory run` it by its own number, or unqueue the epic and queue it again.
- An epic made with `factory new --queue` is tracked the same way.
- An epic with no open sub-issues left can't be queued: close it on GitHub.
- An issue that got sub-issues after it was queued doesn't start, and says to queue it again.
  A run it already had goes on, and `factory run` with its number continues that run.

### Its limits

- `concurrency.max_runs` per project. This counts runs other processes are driving too, such as a `factory run` in another terminal.
- `--max-runs` for the worker, across its projects (default 3).
  Each worker keeps to its own, so two `factory work` in different projects can drive twice as many runs.
- `github.max_starts_per_day` per project (default 10): new runs in the last 24 hours, by anyone.
  - It is a rolling 24 hours, not a calendar day: a run counts for exactly 24 hours after it started.
  - Every started run counts, cancelled and rejected ones included.
  - Continuing a run doesn't count.
  - 0 means the worker starts nothing new in that project.
  - When it holds queued issues back, the worker says so once per project, with the time the next one can start, and again when it lifts.
    `factory status`, `factory issues` and the web Backlog and Inbox show the same line while it holds.
    The web app's header shows it too, as "start limit until" the time the first held project can start again.

### The usage limit

- When an agent hits your Claude subscription's usage limit, the run stops where it is.
- The worker then starts and continues nothing more; runs already going carry on, and stop when they hit it too.
- The pause lasts until the reset time the agent reported, or 30 minutes when it didn't say.
- Then the worker continues the stopped runs before anything new.
- Without a worker, run `factory run` again after the reset: it continues the stopped stage.

### Stopping

- `factory stop` works through a `stop.json` in the factory's data folder, so it reaches workers in other terminals.
  The data folder is `%LOCALAPPDATA%\software-factory` on Windows, `~/.config/software-factory` elsewhere, or `FACTORY_DATA_DIR`.
- A worker obeys only a request made after it started.
- Ctrl+C in the worker's terminal interrupts its runs like `factory stop --now` and exits.
- A running worker keeps a file in `workers/` in the same folder, so `factory upgrade` knows not to replace the factory under it.
- While `factory upgrade` checks and installs, it holds an `upgrading.json` there, and a worker refuses to start.

### Pausing a run

`factory pause <run>` stops one run and keeps it; `factory stop --now` stops every run of a worker and the worker itself.

- The worker driving the run sees the pause within a few seconds, from any terminal or from the web app.
- It kills the run's agent or the quality gate's check, with every process they started, on Windows too.
- The run stays in the stage it was in: no round is lost, no loop counter goes up, and no failure is recorded.
  The killed agent is recorded as `cancelled`, not as an error.
- Its worktree, branch and PR are left as they are.
- The worker gives the run back and goes on with its other runs; `factory serve` keeps serving.
- Paused is a mark next to the run's state, not a state: `factory status` shows `build (paused)`, `factory show` says since when.
- No worker continues a paused run, even after a restart, until it is unpaused.
- `factory unpause <run>` clears the mark; the worker continues the run from the stage it was paused in at its next look.
- `factory run <issue>` also continues a paused run, in that terminal: asking to run it is the word to continue.
- A run waiting for you or for the issue's author can be paused too; only the mark is set.
  Approving, resuming or answering it keeps it paused: `factory approve` and `factory resume` then say so instead of driving it.
- Pausing a run that is already paused changes nothing; pausing a finished run is refused.
- This pause is yours; the worker's own pause on the [usage limit](#the-usage-limit) is unrelated and lifts by itself.

## When a run stops for you

A run stops for you (escalates) when:

- a gate is set to `human`, or a [hard rule](pipeline.md#hard-rules) was hit;
- an agent failed, or the builder said it was blocked;
- a loop reached its cap, or stalled
  (with `loops.settle`, unless [the settler](pipeline.md#the-settler) finds a next move);
- the run reached its [budget](pipeline.md#budget) (`budget reached` in `factory status`);
- a required check failed, or review threads are open on the PR.

`factory run` tells you why, and so do `factory status`, `factory show` and the web Inbox.

### Stalls and rounds

- A round is one pass through the build, the quality gate and the reviews.
- Round numbers keep counting after a resume, so earlier rounds' files are never overwritten.
- A stall names both rounds.
  For example `stalled: quality gate failed the same way in rounds 2 and 3 (see round-2/checks.md and round-3/checks.md)`.
- After a resume, stall detection starts afresh (with or without `--reset-loops`).
  Only two more identical failures in a row stop the run again.
- If an agent's output file is missing or malformed, the agent gets one retry with the problems listed; then the run stops for you.
- What the run left behind is described in [Run artifacts](run-artifacts.md).

### Approve, resume, reject or cancel

- `factory approve` lets a run waiting at a gate continue; `factory reject` ends it.
- `factory approve <run> --budget <usd>` lets a run that stopped at its budget continue, with its run limit raised to `<usd>` for this run.
  `--round-budget <usd>` raises its round limit; give both when both limits were reached.
  See [Pipeline: Budget](pipeline.md#budget).
- `factory resume` sends any run waiting for you, at a gate too, back to a stage.
  - It goes back to any stage up to where the run waits, or one step onward from there.
  - At a gate, sending it back to build with `-m "what to fix"` is the alternative to approving or rejecting it.
  - `--reset-loops` gives the build, review, spec and re-sync loops a fresh budget.
    Use it when a loop cap stopped the run: without it, the run stops again at once.
  - It does not raise a spending budget: a run still over it stops again before its next agent turn.
- `factory cancel` stops the run, its agent and its checks.
- `factory approve` and `factory resume` carry on driving the run in the same terminal, as `factory run` would.
  With `--no-run` they only record the decision.
- They apply the config on the default branch, like `factory run`, so a local edit can't change where an approved run goes.

### When a required check fails

- The merge stage stops for you when a check branch protection requires fails on the PR.
- `factory checks <run>` lists the failed checks.
  For code scanning checks (CodeQL or another SARIF tool) it adds their open alerts on the PR's head: rule, severity, file and line, link.
- A check counts as code scanning when the PR has open alerts from a tool of the check's name.
- **A real problem**: send the run to the builder, e.g. `factory resume <run> --to build --reset-loops -m "CodeQL: Missing rate limiting at src/drafts.ts:296"`.
- **A false positive**: `factory dismiss <run> <alert> --reason false-positive -m "why"`.
  - The reasons are GitHub's: `false-positive`, `wont-fix` or `used-in-tests`.
  - The message is required; GitHub takes at most 280 characters.
  - Only an open alert of a failed required check on the run's own PR can be dismissed.
  - It is your decision, recorded on the run; agents never dismiss alerts.
  - GitHub then updates the check in place, without a new CI run.
  - When no required check fails any more, the run goes back to merge, which checks everything again on the same commit.
  - A merge approval you already gave still holds, since the commit did not change; without one, the merge gate decides as usual.
  - While a check still fails (other alerts are open, or GitHub has not updated it yet), the run keeps waiting.
  - Dismissing needs a `gh` login whose token may write code scanning alerts (the `security_events` scope, or Code scanning alerts: write).
- **Any other failed required check** can't be accepted from the factory: branch protection would refuse the merge anyway.
  Only the builder path is offered for it.

### When review threads or checks are open on the PR

By default the merge gate waits for you while the PR has unresolved review threads, or failed checks branch protection doesn't require.
What you can do about them: [Open review threads and failed checks](pipeline.md#open-review-threads-and-failed-checks).

## Merging or closing on GitHub

- You can also merge or close the PR, or close the issue, yourself on GitHub at any point.
- The next `factory status`, `factory run` or `factory sync` sees it.
- A merged PR marks the run `done`, with a `merge` decision holding the merge commit.
- A PR closed without merging marks it `cancelled`. You don't need `factory cancel`.
- An issue closed on GitHub (done in another PR, a duplicate, not planned) marks a run without an open PR `cancelled`.
  - The decision says how and by which PRs it was closed, e.g. `issue #173 was closed on GitHub (completed, by #221)`.
- A run whose issue was closed while its PR is still open is left for you, since closing a PR is your call.
  - `factory status` shows `issue closed` in its WAITING column; `factory show` and the web app say what cancelling does.
  - `factory cancel` (or Cancel run in the web app) then also closes the PR, with a comment, and deletes its branch.
  - It asks GitHub first: an issue reopened since is recorded open again, and the PR stays.
  - If GitHub refuses to close the PR, the run is not cancelled and the output says why; close the PR on GitHub and the next sync cancels the run.
- An issue reopened on GitHub is recorded open again; it is not queued again until you queue it.
- Runs whose PR and issue are both open are left alone.
- If GitHub can't be reached, the command prints a warning and carries on.

## Cleaning up finished runs

- When a run ends, its worktree (`.worktrees/<run>`, a full checkout with `node_modules`) and its branches are removed.
- Its run folder, `.factory/runs/<run>/`, is never touched.
- **Merged** (`done`):
  - The worktree and the local branch go when everything in them was part of the merged PR.
  - The remote branch goes too, unless GitHub already deleted it, or someone pushed to it after the merge.
- **Rejected, cancelled or failed**:
  - The worktree and the local branch go only when everything in them is on the remote.
  - The remote branch stays, so a closed PR can be reopened from it.
- **Work that would be lost is kept.**
  - Uncommitted changes keep both the worktree and the branch.
  - So do commits on the branch or the worktree's HEAD that are not on the remote (or, for a merged run, not in what was merged).
  - The reason is noted in the run's events.
    Once a later cleanup removes them, that is noted too, so the run no longer says it was kept.
- **Who does it:**
  - the worker that finished the run, once it has stopped;
  - `factory reject`, and `factory cancel` of a run no worker is driving, right away;
  - `factory status`, `factory sync` and `factory run`, right away, for runs they finish themselves because their PR or issue was closed or merged on GitHub;
  - `factory status`, `factory sync` and `factory run`, for finished runs not cleaned up yet, 2 minutes after they finished and only once no worker holds them.
    So a worker that is still stopping is never disturbed.
    A worker that died holds its run until its lease runs out.
- **If cleanup fails** (for example, a file locked on Windows, or the remote out of reach):
  - it's a warning in the output and the run's events, never a failure of the run;
  - a worktree that can't be removed is tried again a few times over a few seconds first;
  - the output lists only what was really removed;
  - the next `factory status` or `factory run` tries again, and finishes a removal that stopped half way.
- **`factory cleanup`** removes what older runs left behind.
  - `factory cleanup --dry-run` lists it first.
  - Like the automatic cleanup, it waits 2 minutes after a run finished, and leaves a run a worker still holds to that worker.
    It lists the runs it left alone, with why.
  - `factory cleanup --now` skips the 2 minutes; a run a worker still holds is still left to it.
  - It also looks again at runs that were kept, so after you push their work, `factory cleanup` removes them.
  - A merged run whose remote branch was kept (someone pushed to it after the merge) has nothing left on your machine: its worktree and local branch are removed.
  - The web app does the same: "Clean up finished runs" on the Runs screen, and "Clean up" on a finished run's details ([Web mode](web-mode.md)).

[All docs](README.md)
