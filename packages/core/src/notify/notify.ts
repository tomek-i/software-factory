import type { FactoryConfig, NotifyTarget } from "@factory/shared";

/**
 * Where the secrets of notification targets come from: the factory's own environment, never the
 * config file, which is in the repository. Agents and checks never get them (AGENT_ENV_DENYLIST,
 * CHECK_ENV_DENYLIST).
 */
export const NOTIFY_ENV_VARS = ["FACTORY_NTFY_TOKEN", "FACTORY_TELEGRAM_BOT_TOKEN", "FACTORY_WEBHOOK_URL"];

/** What a message is about. A target hears about `paused` with `waiting`: in both, nothing moves until someone acts. */
export type NotifyEvent = "waiting" | "failed" | "merged" | "paused";

export interface Notification {
  event: NotifyEvent;
  /** One line, e.g. "shop #12 waits for you". */
  title: string;
  /** A few short lines. */
  body: string;
  /** The run in the web app, when `notify.base_url` is set. */
  link?: string;
}

export interface NotifyDeps {
  fetch?: typeof fetch;
  /** Where the tokens are read; the process's own environment by default. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface Sent {
  /** The target as messages about it name it, e.g. "ntfy (target 1)". Never its URL, which can be a secret. */
  target: string;
  error?: string;
}

const TIMEOUT_MS = 5000;

export function targetName(target: NotifyTarget, index: number): string {
  return `${target.type} (target ${index + 1})`;
}

/** Whether a target wants to hear about the event. */
export function wants(target: NotifyTarget, event: NotifyEvent): boolean {
  return (target.events as readonly string[]).includes(event === "paused" ? "waiting" : event);
}

/**
 * Send to every target that wants to hear about it (or to every target, for a test), all at once.
 * Never throws: a failed send is reported in the result, with the target's secrets taken out of the error.
 */
export async function notifyAll(config: FactoryConfig["notify"], notification: Notification, deps: NotifyDeps = {}, everyTarget = false): Promise<Sent[]> {
  const chosen = config.targets.flatMap((target, index) => (everyTarget || wants(target, notification.event) ? [{ target, index }] : []));
  return Promise.all(
    chosen.map(async ({ target, index }): Promise<Sent> => {
      const name = targetName(target, index);
      const env = deps.env ?? process.env;
      try {
        await send(target, notification, env, deps);
        return { target: name };
      } catch (err) {
        return { target: name, error: hideSecrets((err as Error).message ?? String(err), target, env) };
      }
    }),
  );
}

async function send(target: NotifyTarget, n: Notification, env: NodeJS.ProcessEnv, deps: NotifyDeps): Promise<void> {
  const request = requestFor(target, n, env);
  const response = await (deps.fetch ?? fetch)(request.url, {
    method: "POST",
    headers: request.headers,
    body: request.body,
    signal: AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS),
    // A redirect could carry the token in the URL or headers somewhere else.
    redirect: "error",
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 200).trim();
    throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
  }
}

function requestFor(target: NotifyTarget, n: Notification, env: NodeJS.ProcessEnv): { url: string; headers: Record<string, string>; body: string } {
  switch (target.type) {
    case "ntfy": {
      // ntfy reads these headers as plain text: no line breaks, and only what fits in a header.
      const headers: Record<string, string> = { Title: headerSafe(n.title), Tags: TAGS[n.event] };
      if (n.link) headers.Click = n.link;
      if (env.FACTORY_NTFY_TOKEN) headers.Authorization = `Bearer ${env.FACTORY_NTFY_TOKEN}`;
      return { url: target.url, headers, body: n.body };
    }
    case "telegram": {
      const token = env.FACTORY_TELEGRAM_BOT_TOKEN;
      if (!token) throw new Error("FACTORY_TELEGRAM_BOT_TOKEN is not set");
      const text = [n.title, n.body, n.link].filter(Boolean).join("\n\n");
      const body = {
        chat_id: target.chat_id,
        ...(target.topic_id !== undefined ? { message_thread_id: target.topic_id } : {}),
        text,
        link_preview_options: { is_disabled: true },
      };
      return { url: `https://api.telegram.org/bot${token}/sendMessage`, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    }
    case "webhook": {
      const url = target.url ?? env.FACTORY_WEBHOOK_URL;
      if (!url) throw new Error("the target has no url and FACTORY_WEBHOOK_URL is not set");
      const text = [n.title, n.body, n.link].filter(Boolean).join("\n");
      // `text` is what Slack reads, `content` what Discord reads; the rest is for anything else. Issue
      // titles are anyone's text: Slack must not read `<!channel>` or a disguised `<url|link>` in them,
      // and Discord must not ping anyone.
      const body = {
        text: text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
        content: text,
        allowed_mentions: { parse: [] },
        event: n.event,
        title: n.title,
        body: n.body,
        link: n.link ?? null,
      };
      return { url, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    }
  }
}

const TAGS: Record<NotifyEvent, string> = { waiting: "raising_hand", paused: "hourglass", failed: "x", merged: "white_check_mark" };

/**
 * Header values can't hold line breaks, and only plain ASCII arrives as written: anything else is
 * sent RFC 2047-encoded as UTF-8, which ntfy decodes.
 */
function headerSafe(text: string): string {
  const line = text.replace(/[\r\n]+/g, " ");
  return /^[\x20-\x7e]*$/.test(line) ? line : `=?UTF-8?B?${Buffer.from(line, "utf8").toString("base64")}?=`;
}

function hideSecrets(message: string, target: NotifyTarget, env: NodeJS.ProcessEnv): string {
  const secrets = NOTIFY_ENV_VARS.map((name) => env[name]).filter((v): v is string => !!v);
  // A webhook URL often is the secret (Slack, Discord); an ntfy topic URL can be too.
  if ("url" in target && target.url) secrets.push(target.url);
  let out = message;
  for (const secret of secrets.sort((a, b) => b.length - a.length)) out = out.split(secret).join("***");
  return out;
}
