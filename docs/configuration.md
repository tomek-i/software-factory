# Configuration

What you can set in `.factory/config.yaml`, and how to go back to the defaults.
`factory init` writes the file with comments; this page is the overview.
The web app's [Settings screen](web-mode.md#settings) shows every setting and saves a change to the default branch for you.

- Runs read the config from your **default branch on GitHub**, not from your working copy.
  Commit and merge a change before it takes effect, so a branch can never change the rules it is judged by.
- Anything the file leaves out uses the factory's default.
  New settings and changed defaults reach your project with the next factory update.
- A value written in the file stays as it is.

## The sections

| Section | What it sets |
|---|---|
| [`project`](#project) | The project's name and the branch the factory builds from |
| [`checks`](#checks) | The commands that must pass before reviews start |
| [`app`](#app) | How to start your app for screenshots and videos of UI changes |
| [`gates`](#gates) | Where a run stops for you |
| [`hard_rules`](#hard_rules) | Changes that always stop for you |
| [`merge`](#merge) | How and when the PR is merged |
| [`loops`](#loops) | How often a run may go back to an earlier stage |
| [`budget`](#budget) | What a run's agents may spend before it stops for you |
| [`reviews`](#reviews) | Which review lenses run |
| [`security`](#security) | The deep security scan of each change, and `factory audit` |
| [`models`](#models) | Which model and effort each agent uses |
| [`concurrency`](#concurrency) | How many runs go on at once |
| [`trust`](#trust) | Whose issues and comments count as the spec |
| [`github`](#github) | Status labels and the daily start limit |
| [`notify`](#notify) | Messages when a run needs you, fails or merges |

## project

- `name`: the project's name, as the factory shows it.
- `default_branch` (default `main`): the branch the factory builds from and reads this file from.

## checks

The commands that must all pass before reviews start (the [quality gate](pipeline.md#quality-gate)).
Each check has:

- `name`;
- `run`: a shell command, run in the run's worktree;
- `timeout_sec` (default 900);
- `retries`: how often a failed check runs again before the gate fails (default 1).

## app

How to start your app, so the factory can show a UI change in the PR with screenshots and a video.
Leave `start` unset and nothing is captured.

- `start`: a shell command, run in the worktree.
- `url` (default `http://localhost:{port}`): must contain `{port}`, which the factory fills in.
- `port_env` (default `PORT`): the environment variable that carries the port.
- `ready_timeout_sec` (default 180): how long `url` may take to answer.
- `narrate` (default `auto`): `auto`, `off` or a path to `narrate.mjs` (see [Narrated walkthrough](capture.md#narrated-walkthrough)).
- `env`: names of variables to pass from your environment to the app.
  The app otherwise gets only a minimal environment, and tokens are never passed.
- `sign_in`: a shell command that signs a test user in, for pages behind a login.
  It writes a Playwright session to `$FACTORY_SESSION_FILE`; the app's address is in `$FACTORY_APP_URL` (see [Pages behind a login](capture.md#pages-behind-a-login)).
- `allow_origins` (default none): sites a page may be redirected through on its way back to the app, such as a login service.
  Each is `https://` and a host, or `https://*.<domain>` for a domain's subdomains.
- `notes`: how to reach your pages (test data, stable paths), for the agent that plans the screenshots.
  At most 2,000 characters.

For example:

```yaml
app:
  start: "pnpm install && pnpm dev"
  sign_in: "node scripts/demo-sign-in.mjs"
  allow_origins: ["https://*.clerk.accounts.dev"]
  notes: |
    The demo project is at /demo/project; its settings are at /demo/project/settings.
```

## gates

A gate is a point where a run can stop for you.
Each gate has a mode:

- `always`: pass through.
- `auto`: the agent decides, or stops for you with its reasons.
- `human`: always stop for you.

| Gate | Default | Where |
|---|---|---|
| `issue_writer` | `human` | before `factory new` creates its issues |
| `triage` | `auto` | after triage reads the issue |
| `critic` | `auto` | after the spec critic checks the spec |
| `review` | `auto` | after the reviews |
| `pr` | `always` | before the PR is opened |
| `merge` | `human` | before the PR is merged |

- The config also accepts a `plan` gate (default `always`), but no stage uses it yet.
- Whatever the mode, [hard rules](pipeline.md#hard-rules) and untrusted authors always stop for you.

## hard_rules

Changes that always stop for you, whatever the gate mode.
Among them: protected paths, new dependencies, lockfile changes, secret and environment files, and deleted files the issue doesn't name.

- `paths`: protected paths to add, as repo-relative globs using only `*`, `**` and `?`.
  They add to the factory's own protected paths; they can never remove one.
- `triggers` can't switch a rule off either: every trigger always applies.
- The full list of rules: [Hard rules](pipeline.md#hard-rules).

Only a per-run `factory run --unsafe` lifts them; it can never be set in this file.

## merge

- `method` (default `merge`): `merge`, `squash` or `rebase`, as the repo allows.
- `checks_timeout_min` (default 30): how long to wait for the PR's required checks before asking you.
- `open_feedback` (default `ask`): what to do about unresolved review threads, and failed checks branch protection doesn't require:
  - `ask`: wait for you;
  - `fix`: send them to the builder;
  - `ignore`: don't look at them.
- `comment_bots` (default `["github-advanced-security[bot]"]`): apps whose threads `fix` may act on without you.
- `followup_issues` (default `true`): open an issue for each review note the builder defers before the merge; off, its thread only says it was deferred.
- `queue_followups` (default `false`): queue those follow-up issues for the factory, rather than leave them for you to pick.
  They are opened by your account, so they run trusted if that account is in `trust.authors`.

More: [The factory's own review notes](pipeline.md#the-factorys-own-review-notes) and [Open review threads and failed checks](pipeline.md#open-review-threads-and-failed-checks).

## loops

A loop sends a run back to an earlier stage. Each has a cap; at the cap the run stops for you.

| Setting | Default | Counts |
|---|---|---|
| `max_critic_rounds` | 2 | the spec critic sending the spec back to refine |
| `max_build_iterations` | 5 | failed checks sending the build back |
| `max_review_rounds` | 3 | confirmed review findings sending the build back |
| `max_resyncs` | 3 | the merge stage sending the build back: conflicts, failed re-checks, open feedback with `fix` |
| `settle` | `false` | not a cap: `true` lets an agent decide what happens when a loop back to the build stops, before you are asked ([The settler](pipeline.md#the-settler)) |

## budget

What a run's agents may spend, in USD, before the run stops for you.
Both are unset by default: no limit.

| Setting | Default | Limits |
|---|---|---|
| `run_usd` | unset | what all of the run's agent turns cost together |
| `round_usd` | unset | what the current round's agent turns cost |

- Try 3 to 5 times your median run cost, which `factory cost` shows.
- The cost is what Claude Code reports for each agent turn, as `factory cost` sums it.
- A round starts when the run moves into build: its first build, or a loop or a human sending it back there.
  Sending a run back to build after it stopped in build, or after it stopped at its budget, carries on the same round.
  So resuming never resets a round's spend; only raising its limit lets the run go on.
  Before the first build, the planning turns (triage, refine, the spec critic) are the current round.
- The deep security scan (`security.scan_when`) runs outside the agents the factory counts, so its cost is not in either limit.
- When and how a run stops at its budget: [Pipeline: Budget](pipeline.md#budget).

## builder

| Setting | Default | Meaning |
|---|---|---|
| `resume_follow_ups` | `false` | when a run comes back to the builder, resume its earlier session rather than start a fresh one |

- Off, each round starts a fresh session with a summary of the earlier work and why the run is back.
- A resumed session re-reads everything before it on every turn, so a fix round costs more than the first build.

## reviews

- `always` (default `code`, `security`, `docs`): the review lenses that look at every change.
- `ui` (default `ux`, `ui`): the lenses that only look at UI changes.
- The `acceptance` lens, which checks the issue's acceptance criteria, always runs.

## security

A deep scan of each change with Anthropic's [claude-security](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/claude-security) Claude Code plugin, as one more review lens, `security-scan`.
Install it first: `/plugin install claude-security@claude-plugins-official`.
See [Pipeline: Deep security scan](pipeline.md#deep-security-scan) for what it does with the findings.

| Setting | Default | What it does |
|---|---|---|
| `scan_when` | `off` | `off`, `high_risk` (only when triage rated the risk HIGH) or `always` |
| `scan_tool` | `auto` | `auto` finds the plugin in Claude Code's plugin cache; `off`; or a path to its `scripts/cli.py` |
| `scan_effort` | `low` | `low`, `medium` or `high`, passed to the scan; higher costs more |
| `scan_timeout_min` | 60 | a longer scan is stopped and the review goes on without it |
| `audit_effort` | `medium` | the effort of [`factory audit`](security-audit.md), a scan of the whole default branch |
| `audit_schedule` | `off` | `weekly` or `monthly`: `factory work` and `factory serve` audit the default branch when the newest audit is older than that |
| `audit_timeout_min` | 240 | a longer audit is stopped and recorded as failed; the plugin's partial output stays in its folder |

- `scan_tool` applies to `factory audit` too: `off` turns audits off.
- The scan runs many agents on your Claude Code login, so it costs several times a review lens.
- Its model is `models.reviews.security-scan` (and `models.high_risk.security-scan` or `models.low_risk.security-scan` by the rated risk), else Opus.
  `default` and `roles.reviewer` don't reach it: the scan runs its agents in auto mode, which not every model supports.

## models

The model and effort for each agent role and review lens, with overrides by the risk triage rated.

- `high_risk`: used when triage rates the risk HIGH (recommended: opus at high effort for the builder and the code lens).
- `low_risk`: used when triage rates the risk LOW (recommended: sonnet at medium effort for the builder).
- Triage itself runs before there is a rating, so neither applies to it.
- Triage and the spec critic are recommended sonnet at medium effort: they read and judge text, which sonnet does well for much less.
- Most specific wins: `high_risk` or `low_risk` > `reviews` (per lens) > `roles` > `default`.
- Model and effort resolve separately: a `roles.builder` that sets only the effort still gets the recommended `low_risk` model on a LOW run.
  Set the builder's model to keep it on every run.

- Left out, every agent uses the recommended model.
  The recommendations are `DEFAULT_MODELS` in `packages/shared/src/config.ts`, shown commented out in a new config.
- Whatever the file sets wins over every recommendation.
  `default` and `effort` reach every agent the file doesn't name; the recommendations only fill in the rest.
- A config written by an older `factory init` spells out the models of that time.
  `factory config reset models` gives it the current recommendations.

## concurrency

- `max_runs` (default 2): how many runs `factory run` drives at once, and how many the worker drives per project.
- How many runs on the machine run their checks at once is a setting of the machine, not of the repo: see [This machine](#this-machine).

## trust

Whose issues and comments count as the spec. See [Trust](trust.md).

## github

- `status_labels` (default off) and `label_prefix` (default `factory`): see [Status labels](#status-labels).
- `max_starts_per_day` (default 10): how many new runs the worker starts per project in a rolling 24 hours.
  Every started run counts, cancelled and rejected ones included.
  When it holds queued issues back, `factory status`, `factory issues`, `factory work` and the web app (header, Inbox and Backlog) say so, and when the next one can start.
  See [Its limits](runs.md#its-limits).
- `poll_interval_sec` (default 120, at least 30): how often `factory work` and `factory serve` sync each project with GitHub.
  Each time they sync the issues, finish runs whose PR or issue was closed there, and send back to triage the runs whose questions were answered on the issue.
  See [Syncing with GitHub](runs.md#syncing-with-github).

### Status labels

- With `github.status_labels: true`, the factory mirrors a run's status onto its issue as labels.
- The labels are `factory`, `factory:in-progress`, `factory:needs-info`, `factory:needs-human` and `factory:unsafe`.
- `github.label_prefix` sets the prefix (default `factory`).
- A run in a working stage (intake to learn) puts `factory` and `factory:in-progress` on its issue.
- A run waiting for its author's answers puts `factory` and `factory:needs-info` on it.
- A run waiting for a human puts `factory` and `factory:needs-human` on it.
- A run started with `--unsafe` adds `factory:unsafe` until it finishes.
- Only one status shows at a time: each change removes the factory's other status labels.
- A finished run (done, rejected, failed or cancelled) has all five removed.
- The labels are set when a drive starts or continues a run, on every move after that, and after a human's approve, resume, answer, reject, dismiss or cancel.
  A run that reconcile finishes, because its PR or issue was closed or merged on GitHub, has them removed too.
- A queued issue with no run yet gets no label.
- Whether they are on, and the prefix, are read from the config on the default branch.
- The issue's other labels are never touched.
- Setting a label is best effort: a failure, such as a label `factory init` has not created, only warns.
  A drive shows the warning as an event on the run; the CLI prints it after the action.
  The run moves exactly as it would without labels.
- With `status_labels` off, the factory sets and removes no label at all.
- They are display-only and never read as input.
  Work is picked locally, never from GitHub labels, so nobody on GitHub can feed issues into your factory.
- `factory init --labels` turns them on and creates the labels.
  If you turn them on by hand instead, run `factory init` again to create the labels.

## notify

Messages by ntfy, Telegram or a webhook when a run needs you, fails or merges.
No targets by default.
Tokens come from environment variables, never from this file.
See [Notifications](notifications.md).

## This machine

Some limits belong to the machine rather than to a repo, because every factory process on it must agree on them.
They live in `machine.json` in the factory's data folder, not in `.factory/config.yaml`:
`%LOCALAPPDATA%\software-factory\machine.json` on Windows, `$XDG_CONFIG_HOME/software-factory/machine.json` elsewhere (`~/.config/software-factory/machine.json`), or in `FACTORY_DATA_DIR`.

```json
{ "check_slots": 2 }
```

- `check_slots` (default 1, at most 16): how many runs on this machine may run their quality gate checks at once (see [Check slots](runs.md#check-slots)).
  - It counts across every project and every factory process: `factory serve`, `factory work` and `factory run`.
  - It is separate from `concurrency.max_runs` and `--max-runs`.
  - The environment variable `FACTORY_CHECK_SLOTS` overrides it for the processes that inherit it.
- A missing or invalid file means the defaults.
  A run that has to wait for a check slot says so when the file or `FACTORY_CHECK_SLOTS` was not valid.
- A change applies to the next run that reaches the gate.

## What steers the agents

Besides this file, the agents are steered by:

- `.factory/prompts/<role>.md`: your own prompt for an agent role, replacing the shipped one;
- `.factory/lessons.md`: the [lessons](lessons.md) you approved;
- the repo's root `CLAUDE.md` (see [Project notes](agent-permissions.md#project-notes-claudemd)).

All of them, like this file, are read from `origin/<default branch>`, never from your working copy.
So a checked-out branch can't change its own checks, trust list, gates or prompts, and a `CLAUDE.md` changed on a run's branch has no effect on that run's agents.
Commit and push changes before they take effect.

## Going back to the defaults

```sh
factory config reset models                 # a whole section
factory config reset models.roles.builder   # one entry
factory config reset --all                  # everything except project, checks, app and trust
```

- It removes those lines, and the comments right above them, from the working copy's `.factory/config.yaml`.
- It leaves the rest of the file as it was.
- Commit the change and merge it: runs read the config from the default branch on GitHub.

[All docs](README.md)
