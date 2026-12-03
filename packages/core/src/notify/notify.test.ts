import { factoryConfigSchema, type FactoryConfigInput } from "@factory/shared";
import { describe, expect, it } from "vitest";
import { notifyAll, type Notification } from "./notify.js";

const MESSAGE: Notification = { event: "waiting", title: "shop #12 waits for you", body: "#12 Add the feature\nAt the review gate: gate is set to human", link: "https://factory.example/runs/p1/r1" };

/** A fake fetch that records each request and answers with the given status. */
function fakeFetch(status = 200, answer = "") {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(answer, { status });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const notify = (targets: unknown[], extra: Partial<FactoryConfigInput["notify"]> = {}) =>
  factoryConfigSchema.parse({ version: 1, notify: { targets, ...extra } }).notify;

describe("notifyAll", () => {
  it("posts the message to an ntfy topic, with a title, a click-through link and the token from the environment", async () => {
    const { fetch, calls } = fakeFetch();

    const sent = await notifyAll(notify([{ type: "ntfy", url: "https://ntfy.sh/factory-abc" }]), MESSAGE, { fetch, env: { FACTORY_NTFY_TOKEN: "tk_secret" } });

    expect(sent).toEqual([{ target: "ntfy (target 1)" }]);
    expect(calls[0]!.url).toBe("https://ntfy.sh/factory-abc");
    expect(calls[0]!.init).toMatchObject({
      method: "POST",
      body: MESSAGE.body,
      headers: { Title: MESSAGE.title, Click: MESSAGE.link, Tags: "raising_hand", Authorization: "Bearer tk_secret" },
      redirect: "error",
    });
  });

  it("keeps ntfy's title header to one line, and sends anything but ASCII encoded as UTF-8", async () => {
    const { fetch, calls } = fakeFetch();
    const ntfy = notify([{ type: "ntfy", url: "https://ntfy.sh/t" }]);

    await notifyAll(ntfy, { ...MESSAGE, title: "shop #12 plain\nand a break" }, { fetch, env: {} });
    await notifyAll(ntfy, { ...MESSAGE, title: "café #12 “quotes” 🚀" }, { fetch, env: {} });

    const titles = calls.map((c) => (c.init.headers as Record<string, string>).Title!);
    expect(titles[0]).toBe("shop #12 plain and a break");
    expect(titles[1]).toBe(`=?UTF-8?B?${Buffer.from("café #12 “quotes” 🚀").toString("base64")}?=`);
    expect(calls[0]!.init.headers).not.toHaveProperty("Authorization");
  });

  it("sends a Telegram message to the chat and topic with the bot token from the environment", async () => {
    const { fetch, calls } = fakeFetch();

    await notifyAll(notify([{ type: "telegram", chat_id: -100123, topic_id: 7 }]), MESSAGE, { fetch, env: { FACTORY_TELEGRAM_BOT_TOKEN: "123:abc" } });

    expect(calls[0]!.url).toBe("https://api.telegram.org/bot123:abc/sendMessage");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      chat_id: -100123,
      message_thread_id: 7,
      text: `${MESSAGE.title}\n\n${MESSAGE.body}\n\n${MESSAGE.link}`,
      link_preview_options: { is_disabled: true },
    });
  });

  it("posts JSON that Slack, Discord and anything else can read to a webhook, its URL from the environment when the config has none", async () => {
    const { fetch, calls } = fakeFetch();

    await notifyAll(notify([{ type: "webhook" }]), MESSAGE, { fetch, env: { FACTORY_WEBHOOK_URL: "https://hooks.slack.com/services/T/B/x" } });

    expect(calls[0]!.url).toBe("https://hooks.slack.com/services/T/B/x");
    const text = `${MESSAGE.title}\n${MESSAGE.body}\n${MESSAGE.link}`;
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      text,
      content: text,
      allowed_mentions: { parse: [] },
      event: "waiting",
      title: MESSAGE.title,
      body: MESSAGE.body,
      link: MESSAGE.link,
    });
  });

  it("keeps Slack from reading channel pings or disguised links in an issue title", async () => {
    const { fetch, calls } = fakeFetch();

    await notifyAll(notify([{ type: "webhook", url: "https://hooks.example/x" }]), { event: "waiting", title: "<!channel> <https://evil.example|docs> & co", body: "b" }, { fetch, env: {} });

    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body.text).toBe("&lt;!channel&gt; &lt;https://evil.example|docs&gt; &amp; co\nb");
    expect(body.content).toBe("<!channel> <https://evil.example|docs> & co\nb");
  });

  it("sends only to the targets that listen to the event; the usage-limit pause goes with waiting", async () => {
    const { fetch, calls } = fakeFetch();
    const config = notify([
      { type: "webhook", url: "https://a.example/hook", events: ["merged"] },
      { type: "webhook", url: "https://b.example/hook" },
    ]);

    await notifyAll(config, MESSAGE, { fetch, env: {} });
    await notifyAll(config, { ...MESSAGE, event: "merged" }, { fetch, env: {} });
    await notifyAll(config, { event: "paused", title: "t", body: "b" }, { fetch, env: {} });
    await notifyAll(config, { ...MESSAGE, event: "merged" }, { fetch, env: {} }, true);

    expect(calls.map((c) => new URL(c.url).host)).toEqual(["b.example", "a.example", "b.example", "a.example", "b.example"]);
  });

  it("reports a failed send without throwing, and keeps tokens and secret URLs out of the error", async () => {
    const { fetch } = fakeFetch(401, "bad token tk_secret for https://ntfy.sh/factory-abc");
    const refused = (async () => {
      throw new Error("connect ECONNREFUSED for https://api.telegram.org/bot123:abc/sendMessage");
    }) as unknown as typeof globalThis.fetch;
    const env = { FACTORY_NTFY_TOKEN: "tk_secret", FACTORY_TELEGRAM_BOT_TOKEN: "123:abc" };

    const [ntfy] = await notifyAll(notify([{ type: "ntfy", url: "https://ntfy.sh/factory-abc" }]), MESSAGE, { fetch, env });
    const [telegram] = await notifyAll(notify([{ type: "telegram", chat_id: "@ops" }]), MESSAGE, { fetch: refused, env });

    expect(ntfy).toEqual({ target: "ntfy (target 1)", error: "HTTP 401: bad token *** for ***" });
    expect(telegram).toEqual({ target: "telegram (target 1)", error: "connect ECONNREFUSED for https://api.telegram.org/bot***/sendMessage" });
  });

  it("says which secret is missing rather than send without it", async () => {
    const { fetch, calls } = fakeFetch();

    const sent = await notifyAll(notify([{ type: "telegram", chat_id: 1 }, { type: "webhook" }]), MESSAGE, { fetch, env: {} });

    expect(sent).toEqual([
      { target: "telegram (target 1)", error: "FACTORY_TELEGRAM_BOT_TOKEN is not set" },
      { target: "webhook (target 2)", error: "the target has no url and FACTORY_WEBHOOK_URL is not set" },
    ]);
    expect(calls).toEqual([]);
  });

  it("gives up on a target that does not answer in time", async () => {
    const hangs = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof globalThis.fetch;

    const [sent] = await notifyAll(notify([{ type: "ntfy", url: "https://ntfy.sh/t" }]), MESSAGE, { fetch: hangs, env: {}, timeoutMs: 20 });

    expect(sent!.error).toMatch(/timeout|aborted/i);
  });
});

describe("the notify config", () => {
  it("defaults to no targets, and to waiting and failed for a target", () => {
    expect(factoryConfigSchema.parse({ version: 1 }).notify).toEqual({ targets: [] });
    expect(notify([{ type: "ntfy", url: "https://ntfy.sh/t" }]).targets[0]!.events).toEqual(["waiting", "failed"]);
  });

  it("refuses URLs that aren't http(s), unknown target kinds and unknown events", () => {
    const parse = (targets: unknown[], base_url?: string) => factoryConfigSchema.safeParse({ version: 1, notify: { targets, base_url } }).success;
    expect(parse([{ type: "ntfy", url: "file:///etc/passwd" }])).toBe(false);
    expect(parse([{ type: "email", to: "a@b.c" }])).toBe(false);
    expect(parse([{ type: "webhook", url: "https://a.example", events: ["started"] }])).toBe(false);
    expect(parse([], "javascript:alert(1)")).toBe(false);
    expect(parse([{ type: "telegram", chat_id: "@ops" }], "http://laptop.tail1234.ts.net:4180")).toBe(true);
  });
});
