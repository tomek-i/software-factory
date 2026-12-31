# Web mode

`factory serve` runs the worker and a local web app over every registered repo.
This page covers what each screen shows, what you can do there, and how the app stays private.
The commands are in [Using the factory](usage.md#web-mode).

## What it does

- `factory serve` does what `factory work --all` does: the same picking, limits and stopping, across every project in the project list (see [Working through the queue](runs.md#working-through-the-queue)).
- `factory stop`, `factory stop --now` and Ctrl+C stop it as they stop `factory work`.
- Like the worker, it syncs every project with GitHub every `github.poll_interval_sec`, so the Backlog picks up new and closed issues on its own.
  It also finishes runs whose PR or issue was closed there.
  It sends a run back to triage once the issue's author or a trusted author answers its questions in a comment, added to the description under `## Answers`.
  See [Syncing with GitHub](runs.md#syncing-with-github).
- It drives each run in a child process of its own, so a run's git, GitHub and check commands never hold up the web app.
  Their progress still streams live; a child stopped by `factory stop --now` that does not give its run back within 10 seconds is killed, its agents with it.
- It serves a web app for every project in the project list.
- It listens on `http://127.0.0.1:4180` unless `--port` says otherwise.
- It prints a link with a session token and opens it in your browser.
  `--no-open` only prints the link.
- The project picker in the header narrows every screen to one project.
- While the daily start limit (`github.max_starts_per_day`) holds a project's queue back, the header says "start limit until" the time the first held project can start again.
  The Inbox and Backlog say it in full, per project (see [Its limits](runs.md#its-limits)).
- The actions are the CLI's (`factory approve`, `reject`, `resume`, `checks`, `dismiss`, `cancel`, `queue`, `unqueue`, `sync`, `new`), with the same rules.
- Live updates cover the runs `factory serve` itself drives.
  A `factory run` in another terminal shows on the next refresh.

## Screens

### Inbox

The runs waiting for you.
Runs waiting for the issue's author are listed below them, and pending drafts of the issue writer last.

- Click a run's title to open its details before deciding.
- An approved or resumed run is continued by the worker within a few seconds, as long as its issue is queued.
- A paused run shows "paused by you", and its card says the worker takes it up only once you continue it.
  - Approving or sending it back records your decision, says so beforehand, and keeps it paused.
  - Once its card is gone, the Inbox says what was done, and that the run stays paused.
  - **Continue** on its card lets the worker take it up again.

What you can do with a waiting run:

- **Approve** (with an optional note) or **Reject** (with a reason) a run at a gate.
- **Send back to…** an earlier working stage (refine, build or review, whichever come before the gate), with a message.
  It is hidden at a gate with none before it (triage).
- **Raise budget…** for a run that stopped at its budget (see [Pipeline: Budget](pipeline.md#budget)).
  - It says what the run spent of each limit it reached, and takes a new amount in USD for each, with an optional note.
  - When both the run's and the round's limit were reached, it asks for both, so the run does not stop again at once.
  - The new limits are for this run only, and each must be above what it spent; the run goes back to the stage it stopped in.
- **Resume** a run parked outside a gate, such as a failed agent, to a stage you pick, with a reason.
  - Each target says what happens and what runs again.
  - Picking intake or triage warns that triage, the spec critic and the build all run again, at a cost.
  - **Reset loop counters** gives the build, review, spec and re-sync loops a fresh budget, as `--reset-loops` does.
    It starts ticked when a loop cap stopped the run, and says which: without it the run stops again at once.
- **Send to builder with this failure**, when the run waits on something concrete: failed required checks, a failed quality gate, or findings the verifier confirmed.
  - It opens the form with target build, the counters reset, and the failure as the message: check name, summary, link, file and line where known.
  - For a failed code scanning check the message lists its open alerts, e.g. `CodeQL: Missing rate limiting (js/missing-rate-limiting) at apps/server/src/drafts.ts:296 (link)`.
  - Everything in it can be edited before sending.
- **Failed checks…** lists the required checks that failed on the run's PR (see [When a required check fails](runs.md#when-a-required-check-fails)).
  - A code scanning check lists its open alerts, each with **Dismiss…**: one of GitHub's reasons and a required comment.
  - Once no required check fails, the run goes back to merge; otherwise it keeps waiting.
  - Any other failed required check can only go to the builder.
- **Cancel run**, for any waiting run.
  A run whose issue was closed on GitHub while its PR is still open says so; cancelling it also closes the PR and deletes its branch.

### The merge-gate card

A run waiting at the merge gate shows what it would merge:

- its PR, linked, with the diff size;
- the checks on the PR's head;
- each review lens's verdict, with the count of review notes;
- its rounds and cost.

Then:

- With a failed check, the failures are listed above the actions, and Approve reads **Approve anyway**. It approves as usual.
- With open review threads or failed optional checks, Approve reads **Merge anyway** (see [Open review threads and failed checks](pipeline.md#open-review-threads-and-failed-checks)).
- These are read from GitHub only for that card, and a head's finished checks are kept, so GitHub isn't asked on every refresh.
- If GitHub can't be read, the card says so, and the rest of it and its actions still work.
- The reason "gate is set to human" is left out there, as it only repeats the gate; other reasons stay.

### Runs

The runs going on across projects, live.

- Each shows its state, round, cost, whether a worker drives it and the agent's latest activity.
- **Pause** stops a run that has not finished and keeps it where it is, as `factory pause` does; **Continue** lets the worker take it up again.
  A paused run shows "paused by you", apart from the worker's own usage-limit pause.
  See [Pausing a run](runs.md#pausing-a-run).
- "All" shows finished runs too, and "Clean up finished runs", which does what `factory cleanup` does:
  - it lists what it removed and what it kept, with why, per project when all projects are shown;
  - a project that fails shows its error, and the others still report what they did;
  - and the runs it left alone: one a worker still holds, or one that finished in the last 2 minutes;
  - "Also clean up the runs that just finished" does what `factory cleanup --now` does.
- Click a run's title to open its details.

### Run details

What `factory show <run>` prints, in the browser.

- The issue, with its GitHub link, and the epic it is part of.
- The gate the run waits at, and the full reason.
- The verdicts of its run folder: triage, spec, build, checks, reviews with their blocking findings, approval, learn.
- Its files, each opened as plain text.
  They hold agent output that read untrusted issue text, so the page never renders it as HTML.
  - Screenshots, videos and other files with no text are listed but not opened; open them from the run folder.
  - A file over 1 MB is not shown either; `factory show <run> <file>` prints it.
- Local paths in it are shortened: relative to the repo or worktree, and the home folder as `~`.
- A run waiting for you has the same actions as in the Inbox, and says what was done once it went through.
- Any run that has not finished has **Pause** or **Continue**, as in the Runs list; a paused run says so.
- A run waiting for the issue's author lists the questions triage or the spec critic asked, with a link to the issue.
  - **Answer** adds your answers to the issue's description under `## Answers`, then triages again.
    Triage reads the description, not comments, so this is how an answer reaches it.
    The description is read from GitHub just before, so an edit made there since isn't lost.
    One saved in the seconds between that read and the edit is, as GitHub can't make an edit conditional.
    Mentions in the answer are quoted, so nobody is notified.
  - **Triage again** is for answers already in the description, or in the repo (such as files the questions asked for).
  - **Cancel run** ends it.
  - The worker continues it once its issue is queued.
    A run started with `--unsafe` is never continued by the worker; the page says to continue it with `factory run`.
- A finished run whose worktree and branch are still there shows them, with why cleanup kept them, if it did.
  "Clean up" removes them now, with the same protections as the automatic cleanup.

### Backlog

Each project's open issues.

- An epic is a row that opens and closes, with its sub-issues indented below it in GitHub's order.
  - Its count, such as "1/3", is how many of its sub-issues are closed; closed ones have no row, and ones in another repository are left out.
  - Epics start open, and the browser remembers the ones you close.
  - "Queue all" queues its open sub-issues (see [Epics](runs.md#epics)).
  - A sub-issue whose epic is closed or not synced is listed like any other issue.
- With a label chosen, an epic stays for the sub-issues that carry it, and one that carries it keeps all of its own.
- Each shows its place in the queue, whether the author is trusted and the state of the latest run.
- A queued issue that depends on an open one says what it waits on instead of its place.
- Set an issue's priority here; "p1 (label)" means it comes from the issue's labels (see [Priority and dependencies](runs.md#priority-and-dependencies)).
- Label badges use the labels' GitHub colors, as of the last sync.
- Queue and unqueue them from here.
- A queued epic says "tracking 4 sub-issues" in place of its place in the queue (see [Epics](runs.md#epics)).
- "Sync now" pulls issues from GitHub and finishes runs whose PR was merged or closed, or whose issue was closed (see [Merging or closing on GitHub](runs.md#merging-or-closing-on-github)).

### New issue

`factory new` in the browser, with the same rules (see [Writing issues from an idea](factory-new.md)).

- Pick a project, describe the idea and start the issue writer.
- Its progress shows live, and it can be stopped.
- The `issue_writer` gate then decides: the issues are created on GitHub right away, or the draft waits for you.
- Issues are queued only if you ticked the box, as with `--queue`.
- A waiting draft shows its fields (title, UI flag, risk, labels, body, and each sub-issue's with what it depends on) for you to edit.
- Saving checks the draft as `factory new --approve` does; a broken edit is refused and the file stays as it was.
- Then create it on GitHub (optionally queued), or discard it.

Differences from the CLI:

- Drafts are named by their exact id, not a prefix.
- One issue writer runs per project at a time; starting another is refused until it ends or is stopped.
- A draft that doesn't parse can only be discarded, or fixed by hand.

### Audits

Each project's [security audits](security-audit.md), newest first, with the schedule it is on.

- Pick an audit to see its findings: severity, claim, file and line, and the evidence, which goes into the issue as written.
  Its notes show too, and why it failed or was skipped.
- "File issue" opens a GitHub issue for a finding, as `factory audit file` does.
  On a public repository it asks first, since the issue would show the vulnerability to everyone.
  A filed finding links to its issue instead.
- "Run audit now" asks the server's scheduler for an audit; it starts when a slot is free and no other audit is going on, whatever the schedule.
  It skips the wait after one that couldn't start.
- When an audit asked for or due can't start (git can't fetch, the config can't be read, another process is auditing), the screen says why.

### Settings

A project's `.factory/config.yaml` as a form, read from its default branch on GitHub, where runs read it (see [Configuration](configuration.md)).

- Each setting shows its help and whether the file sets it; simple ones show their default too.
- "Use default" takes a setting out of the file, so the default applies again.
  An emptied list is saved as an empty list, which for comment bots is not the default.
- A few can't be changed here, with why: the default branch, and the hard-rule triggers, which always apply.
- "Review and save" lists every change.
  Those that let runs do more without you get a warning: gates, trust, protected paths, open feedback, comment bots and the app's environment variables.
- Saving commits the change to the default branch and pushes it.
  - The file's other settings and their comments stay; comments inside a list or map you change, and on a setting you take out, go.
  - Runs and the worker use it from then on; a local checkout sees it after a pull.
  - The commit runs the repository's hooks and signing, which are never skipped.
- The page reads the settings when you open it, after a save, and when you reload; runs moving on don't reset a form you are editing.
- A save is refused, and nothing changes, when:
  - the settings changed on the branch since the page read them: reload and make the change again;
  - the branch refuses the push, as branch protection does: change the file through a PR instead;
  - a value isn't valid, with the reason;
  - nothing would change.
- When the file on the branch isn't a valid config, the page says why and shows the values the file has.
  - A value of the wrong shape is shown as it is: use the default instead, or fix the file by hand.
  - A file that isn't YAML, or is missing, has to be fixed by hand.

## Security

The server can start agents and merge pull requests, so it answers only your own browser:

- it listens on 127.0.0.1;
- it refuses requests whose `Host` isn't its own address;
- it needs the session token from the printed link on every API call;
- it takes changes only from its own page (`Origin`).

The session token:

- It is in the link's `#` part, which never reaches a server.
- The page keeps it (in this browser's storage for that address) and sends it in a header.
- So no other site or local server gets it.
- A new `factory serve` prints a new link.

Other limits:

- A decision is refused when the run has moved on since the page showed it.
  - That covers sending back, resetting loops and dismissing an alert too.
- Settings, `--unsafe` and config can't be changed through it.
- The draft routes that read or write draft files take at most 60 requests per 10 seconds each, then answer 429 with `Retry-After`.
- Asking for an audit and filing a finding take at most 30 requests a minute each.

[All docs](README.md)
