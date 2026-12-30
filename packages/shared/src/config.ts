import { z } from "zod";
import { GATE_MODES } from "./states.js";

const gateMode = z.enum(GATE_MODES);

export const checkSchema = z.object({
  name: z.string().min(1),
  run: z.string().min(1),
  timeout_sec: z.number().int().positive().default(900),
  // A busy machine makes tests time out; a failure that does not repeat is not the builder's to fix.
  retries: z.number().int().min(0).max(5).default(1),
});

/** What the merge stage does about open review threads and failed optional checks (`merge.open_feedback`). */
export const OPEN_FEEDBACK_MODES = ["ask", "fix", "ignore"] as const;
export type OpenFeedbackMode = (typeof OPEN_FEEDBACK_MODES)[number];

export const HARD_RULE_TRIGGERS =["new_dependency", "secrets_or_env_changes", "deletes_files_outside_scope"] as const;

/** Paths that always escalate to a human. Config can add to these but not remove them. */
export const DEFAULT_PROTECTED_PATHS = [
  "**/auth/**",
  "**/migrations/**",
  ".github/workflows/**",
  "infra/**",
  ".factory/**",
] as const;

/**
 * A protected-path glob: repo-relative, forward slashes, only `*`, `**` and `?`. Anything else
 * would match nothing without a word, so a path the user meant to protect would not be.
 */
const protectedPath = z
  .string()
  .min(1)
  .refine((p) => !/[{}[\]\\]/.test(p) &&!p.startsWith("/") && !p.startsWith("./"), {
    message: "use a repo-relative glob with forward slashes and only *, ** and ? (no {a,b}, [abc], leading / or backslashes)",
  });

/**
 * `acceptance` checks the issue's and the spec's acceptance criteria one by one. The engine runs it in
 * every review round whatever `reviews.always` and `reviews.ui` say (see `reviewLenses` in core).
 */
export const REVIEWER_LENSES = ["code", "security", "docs", "ux", "ui", "acceptance"] as const;
/**
 * The lenses an agent reviews, plus `security-scan`: the engine runs the claude-security plugin's
 * scan on the change instead of an agent turn, when `security.scan.when` asks for it.
 */
export const REVIEW_LENSES = [...REVIEWER_LENSES, "security-scan"] as const;
export type ReviewLens = (typeof REVIEW_LENSES)[number];
export const SECURITY_SCAN_WHEN = ["off", "high_risk", "always"] as const;
export const AUDIT_SCHEDULES = ["off", "weekly", "monthly"] as const;
/** What a notification target hears about; `waiting` also covers the usage-limit pause. */
export const NOTIFY_EVENTS = ["waiting", "failed", "merged"] as const;

const httpUrl = z.url({ protocol: /^https?$/ });
const notifyEvents = z.array(z.enum(NOTIFY_EVENTS)).min(1).default(["waiting", "failed"]);
// No secrets here: the file is in the repository. Tokens, and a webhook URL that is itself a secret,
// come from environment variables (see notify/notify.ts in core).
export const notifyTargetSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ntfy"), url: httpUrl, events: notifyEvents }),
  z.object({
    type: z.literal("telegram"),
    chat_id: z.union([z.string().min(1), z.number().int()]),
    // A forum group's topic.
    topic_id: z.number().int().optional(),
    events: notifyEvents,
  }),
  // Without a url, FACTORY_WEBHOOK_URL is used: Slack and Discord webhook URLs are secrets.
  z.object({ type: z.literal("webhook"), url: httpUrl.optional(), events: notifyEvents }),
]);
export type NotifyTarget = z.infer<typeof notifyTargetSchema>;
export const SECURITY_SCAN_EFFORTS = ["low", "medium", "high"] as const;

export const AGENT_ROLES = [
  "issue_writer",
  "triage",
  "refine",
  "critic",
  "builder",
  "reviewer",
  "verifier",
  "settler",
  "capture",
  "approver",
  "learner",
] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

/** Claude Code's `--effort` levels. */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export interface ModelSpec {
  model?: string;
  effort?: Effort;
}

/** A model alias on its own, or a model and/or effort. Either half may be left to the fallbacks. */
const modelSpec = z
  .union([
    z.string().min(1),
    z
      .object({ model: z.string().min(1).optional(), effort: z.enum(EFFORT_LEVELS).optional() })
      .strict(),
  ])
  .transform((spec): ModelSpec => (typeof spec === "string" ? { model: spec } : spec));

/**
 * The recommended model per agent, so a config only holds what a project chose itself and a better
 * default reaches every project that did not override it. These sit below the config as a whole:
 * whatever the config sets (`default` and `effort` included) wins over every recommendation, and a
 * recommendation only fills in what the config leaves open. See `resolveModel`.
 */
export const DEFAULT_MODELS = {
  default: "opus",
  effort: "high",
  roles: {
    // Triage and the critic read and judge text; sonnet does that well for a fraction of opus.
    triage: { model: "sonnet", effort: "medium" },
    issue_writer: { model: "opus" },
    refine: { model: "sonnet", effort: "medium" },
    critic: { model: "sonnet", effort: "medium" },
    // Most of the tokens go here; high effort only when triage rated the risk HIGH.
    builder: { model: "opus", effort: "medium" },
    // Lenses without their own entry.
    reviewer: { model: "sonnet", effort: "medium" },
    // A different model from the reviewers it checks.
    verifier: { model: "sonnet" },
    // Rare, and a wrong call costs a round or lets something through.
    settler: { model: "opus", effort: "medium" },
    approver: { model: "opus" },
    capture: { model: "haiku", effort: "low" },
    learner: { model: "sonnet", effort: "medium" },
  },
  reviews: {
    code: { model: "sonnet", effort: "medium" },
    security: { model: "opus", effort: "high" },
    docs: { model: "haiku", effort: "low" },
    ux: { model: "sonnet", effort: "medium" },
    ui: { model: "haiku", effort: "low" },
    // The scan runs its agents in auto mode, which needs a model that supports it.
    "security-scan": { model: "opus" },
  },
  high_risk: {
    builder: { model: "opus", effort: "high" },
    code: { model: "opus", effort: "high" },
  },
  // Most runs are rated LOW: a small, well-scoped change sonnet builds as well as opus.
  low_risk: {
    builder: { model: "sonnet", effort: "medium" },
  },
} as const satisfies {
  default: string;
  effort: Effort;
  roles: Partial<Record<AgentRole, ModelSpec>>;
  reviews: Partial<Record<ReviewLens, ModelSpec>>;
  high_risk: Partial<Record<AgentRole | ReviewLens, ModelSpec>>;
  low_risk: Partial<Record<AgentRole | ReviewLens, ModelSpec>>;
};

export const APP_NOTES_MAX_CHARS = 2000;

/** An `app.allow_origins` entry: an https origin, or `https://*.<domain>` for a domain's subdomains. */
const allowedOriginSchema = z.string().superRefine((value, ctx) => {
  const refuse = (message: string) => ctx.addIssue({ code: "custom", message });
  if (!/^https:\/\//i.test(value)) return refuse("must start with https://");
  const [, wildcard, host] = /^https:\/\/(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::\d{1,5})?$/i.exec(value) ?? [];
  if (!host || !z.url().safeParse(value).success) return refuse("must be an origin such as https://login.example.com or https://*.example.com, without a path, query or login");
  if (wildcard && (!host.includes(".") || /^[\d.]+$/.test(host))) refuse("a wildcard needs a domain of its own, such as https://*.example.com");
});

export const factoryConfigSchema = z.object({
  version: z.literal(1),
  project: z
    .object({
      name: z.string().optional(),
      // Goes into git commands as a ref, so a name git would read as an option (`--upload-pack=…`)
      // or would refuse as a branch name is rejected here.
      default_branch: z
        .string()
        .regex(/^(?!-)(?!.*\.\.)[^\s~^:?*[\\\p{Cc}]+(?<![./])$/u, "not a valid git branch name")
        .default("main"),
    })
    .prefault({}),
  checks: z.array(checkSchema).default([]),
  app: z
    .object({
      start: z.string().optional(),
      // The app gets a free port per run, so a URL without {port} would point at the wrong app.
      url: z
        .string()
        .refine((u) => u.includes("{port}"), { message: "must contain {port}, which is replaced by the port the app is started on" })
        .default("http://localhost:{port}"),
      port_env: z.string().default("PORT"),
      // How long `start` may take until `url` answers. It also runs in a fresh checkout of the
      // default branch for the before shots, so an install step in `start` has to fit in here.
      ready_timeout_sec: z.number().int().positive().default(180),
      // Names of further variables the app gets from the factory's environment; it gets only what a
      // shell and Node need otherwise. Tokens (GH_TOKEN, ANTHROPIC_API_KEY, ...) are never passed.
      env: z.array(z.string().min(1)).default([]),
      // The narrated walkthrough: `auto` uses the narrate Claude Code plugin when it is installed (and
      // ffmpeg is on PATH), `off` keeps the silent video only, anything else is a path to narrate.mjs.
      narrate: z.string().min(1).default("auto"),
      // Signs a test user in once `url` answers: a shell command that writes a Playwright storage
      // state to $FACTORY_SESSION_FILE. The browser starts from it, so pages behind a login can be shot.
      sign_in: z.string().min(1).optional(),
      // Origins a page may be redirected through and back, such as a login service. A page that ends
      // on one is still never shot.
      allow_origins: z.array(allowedOriginSchema).default([]),
      // For the capture agent only: how to reach the app's pages.
      notes: z.string().max(APP_NOTES_MAX_CHARS).optional(),
    })
    .prefault({}),
  gates: z
    .object({
      issue_writer: gateMode.default("human"),
      triage: gateMode.default("auto"),
      critic: gateMode.default("auto"),
      plan: gateMode.default("always"),
      review: gateMode.default("auto"),
      pr: gateMode.default("always"),
      merge: gateMode.default("human"),
    })
    .prefault({}),
  // The defaults are a floor: config can add paths but never remove them, otherwise an empty list
  // would be a way to switch hard rules off without --unsafe.
  hard_rules: z
    .object({
      paths: z
        .array(protectedPath)
        .default([])
        .transform((paths) => [...new Set([...DEFAULT_PROTECTED_PATHS, ...paths])]),
      triggers: z
        .array(z.enum(HARD_RULE_TRIGGERS))
        .default([])
        .transform(() => [...HARD_RULE_TRIGGERS]),
    })
    .prefault({}),
  loops: z
    .object({
      max_build_iterations: z.number().int().min(1).default(5),
      max_review_rounds: z.number().int().min(1).default(3),
      max_critic_rounds: z.number().int().min(1).default(2),
      // Times the merge stage may go back to the builder because the default branch conflicted or
      // broke the quality gate, or (merge.open_feedback: fix) for open feedback; counted apart from review rounds.
      max_resyncs: z.number().int().min(1).default(3),
      // Let an agent decide what happens when a loop back to the builder reaches its cap or stalls.
      settle: z.boolean().default(false),
    })
    .prefault({}),
  // What a run's agents may spend, in USD, before it stops for a human. Unset: no limit. Checked
  // before each agent turn starts, so the turn that goes over still finishes.
  budget: z
    .object({
      run_usd: z.number().positive().optional(),
      // The current round: since the run last entered build (see roundStarts in pipeline/budget.ts).
      round_usd: z.number().positive().optional(),
    })
    .prefault({}),
  builder: z
    .object({
      // A fix round resumed the builder's whole earlier session, so every turn re-read all of it and
      // cost more than the first build. Off: each round starts fresh with a handoff the engine writes.
      resume_follow_ups: z.boolean().default(false),
    })
    .prefault({}),
  reviews: z
    .object({
      always: z.array(z.enum(REVIEWER_LENSES)).default(["code", "security", "docs"]),
      ui: z.array(z.enum(REVIEWER_LENSES)).default(["ux", "ui"]),
    })
    .prefault({}),
  // The claude-security plugin's scan of the change, as the `security-scan` review lens. It runs many
  // agents, so it costs several times a lens: off unless asked for, or only on RISK: HIGH. The same
  // plugin scans the whole default branch for `factory audit`.
  security: z
    .object({
      // `auto` looks for the plugin in Claude Code's plugin cache, `off` never runs it, anything else
      // is a path to the plugin's `scripts/cli.py`.
      scan_tool: z.string().min(1).default("auto"),
      scan_when: z.enum(SECURITY_SCAN_WHEN).default("off"),
      scan_effort: z.enum(SECURITY_SCAN_EFFORTS).default("low"),
      scan_timeout_min: z.number().positive().default(60),
      // `factory audit`: a scan of the whole default branch, minutes to hours on a big repository.
      audit_effort: z.enum(SECURITY_SCAN_EFFORTS).default("medium"),
      audit_timeout_min: z.number().positive().default(240),
      // `factory work` and `factory serve` run an audit when the last one is older than this.
      audit_schedule: z.enum(AUDIT_SCHEDULES).default("off"),
    })
    .prefault({}),
  models: z
    .object({
      // Only what the config itself sets: the recommendations (DEFAULT_MODELS) are applied below all of
      // it in resolveModel, so that `default` or `roles.reviewer` here still beat a recommended entry.
      default: z.string().min(1).optional(),
      effort: z.enum(EFFORT_LEVELS).optional(),
      roles: z.partialRecord(z.enum(AGENT_ROLES), modelSpec).default({}),
      // Per review lens; a lens without an entry uses roles.reviewer.
      reviews: z.partialRecord(z.enum(REVIEW_LENSES), modelSpec).default({}),
      // Applied on top of everything else when triage rated the issue RISK: HIGH.
      high_risk: z.partialRecord(z.enum([...AGENT_ROLES, ...REVIEW_LENSES]), modelSpec).default({}),
      low_risk: z.partialRecord(z.enum([...AGENT_ROLES, ...REVIEW_LENSES]), modelSpec).default({}),
    })
    .prefault({}),
  concurrency: z
    .object({
      max_runs: z.number().int().min(1).default(2),
    })
    .prefault({}),
  // Whose issue text and comments the agents may treat as the spec. Anything else is handled as
  // untrusted data and triage always waits for a human before it can lead to a build.
  trust: z
    .object({
      authors: z.array(z.string().min(1)).default([]),
      // For private repos where only approved people can open issues.
      everyone: z.boolean().default(false),
    })
    .prefault({}),
  merge: z
    .object({
      // How the factory merges a PR: a merge commit, one squashed commit titled after the PR, or a rebase.
      method: z.enum(["merge", "squash", "rebase"]).default("merge"),
      // How long the merge stage waits for checks that branch protection requires, before asking a human.
      checks_timeout_min: z.number().positive().default(30),
      // Unresolved review threads and failed checks branch protection does not require, read right
      // before the merge: `ask` waits for a human, `fix` sends them to the builder (only threads of
      // trusted authors and `comment_bots`; others still ask), `ignore` merges anyway.
      open_feedback: z.enum(OPEN_FEEDBACK_MODES).default("ask"),
      // Apps whose review threads `fix` may hand to the builder without a human, as GitHub shows them.
      comment_bots: z.array(z.string().min(1)).default(["github-advanced-security[bot]"]),
      // A review note the builder defers before the merge becomes a follow-up issue; off, its thread
      // just says it was deferred.
      followup_issues: z.boolean().default(true),
      // Queue those follow-up issues for the scheduler as well, rather than leave them for a human to pick.
      queue_followups: z.boolean().default(false),
    })
    .prefault({}),
  github: z
    .object({
      // Labels only mirror run status onto GitHub issues. They are never read as input:
      // what the factory works on is decided locally, so nobody can feed it work by labelling an issue.
      status_labels: z.boolean().default(false),
      label_prefix: z.string().default("factory"),
      poll_interval_sec: z.number().int().min(30).default(120),
      max_starts_per_day: z.number().int().min(0).default(10),
    })
    .prefault({}),
  // Messages when a run needs a person, fails or merges. Sending is best effort and never holds a run up.
  notify: z
    .object({
      // Where `factory serve` is reached from the device that gets the message; links point there.
      base_url: httpUrl.optional(),
      targets: z.array(notifyTargetSchema).default([]),
    })
    .prefault({}),
});

export type FactoryConfig = z.infer<typeof factoryConfigSchema>;

/** GitHub logins are case-insensitive. */
export function isTrustedAuthor(config: Pick<FactoryConfig, "trust">, login: string): boolean {
  if (config.trust.everyone) return true;
  const wanted = login.toLowerCase();
  return config.trust.authors.some((a) => a.replace(/^@/, "").toLowerCase() === wanted);
}

/**
 * Whether an issue's own text is the spec. An issue the factory opened itself (`factory new`) was
 * written from the operator's idea, so it is trusted whoever the gh login is. Comments on it by
 * others are not covered: they are judged by their own author.
 */
export function isTrustedIssue(config: Pick<FactoryConfig, "trust">, issue: { author: string; created_by_factory?: boolean }): boolean {
  return issue.created_by_factory === true || isTrustedAuthor(config, issue.author);
}
export type FactoryConfigInput = z.input<typeof factoryConfigSchema>;

/**
 * The model and effort for one agent. Model and effort resolve separately, so an entry that only
 * sets effort keeps the model it would otherwise get. Within the config, most specific wins: the
 * lens, then the role, in the group for the rated risk (`high_risk` or `low_risk`), then lens, role,
 * then `default`/`effort`. Only what the config leaves
 * open comes from the recommendations (DEFAULT_MODELS), in the same order.
 */
export function resolveModel(
  config: Pick<FactoryConfig, "models">,
  target: { role: AgentRole; lens?: ReviewLens; risk?: "LOW" | "MEDIUM" | "HIGH" },
): { model: string; effort: Effort } {
  type Layer = {
    default?: string;
    effort?: Effort;
    roles: Partial<Record<AgentRole, ModelSpec>>;
    reviews: Partial<Record<ReviewLens, ModelSpec>>;
    high_risk: Partial<Record<AgentRole | ReviewLens, ModelSpec>>;
    low_risk: Partial<Record<AgentRole | ReviewLens, ModelSpec>>;
  };
  // The risk triage rated picks one group; with no rating yet (triage itself), neither applies.
  const group = (models: Layer) => (target.risk === "HIGH" ? models.high_risk : target.risk === "LOW" ? models.low_risk : undefined);
  const chain = (models: Layer): (ModelSpec | undefined)[] => [
    target.lens ? group(models)?.[target.lens] : undefined,
    group(models)?.[target.role],
    target.lens ? models.reviews[target.lens] : undefined,
    models.roles[target.role],
    { model: models.default, effort: models.effort },
  ];
  const all = [...chain(config.models), ...chain(DEFAULT_MODELS)];
  return { model: all.find((s) => s?.model)!.model!, effort: all.find((s) => s?.effort)!.effort! };
}

/**
 * The deep security scan's model: only its own entries, then the recommendation. The scan runs its
 * agents in auto mode, which not every model supports, so a cheaper `default` or `roles.reviewer`
 * meant for the agent lenses must not reach it.
 */
export function securityScanModel(config: Pick<FactoryConfig, "models">, risk?: "LOW" | "MEDIUM" | "HIGH"): string {
  const { high_risk, low_risk, reviews } = config.models;
  const group = risk === "HIGH" ? high_risk : risk === "LOW" ? low_risk : undefined;
  return group?.["security-scan"]?.model ?? reviews["security-scan"]?.model ?? DEFAULT_MODELS.reviews["security-scan"].model;
}
