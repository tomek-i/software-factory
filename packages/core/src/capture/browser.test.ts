import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { tempDir } from "../../test/helpers.js";
import { leftApp, originListed, redirectsAway, shootApp, withoutQueries, type Trip } from "./browser.js";

const origin = "http://127.0.0.1:4701";

describe("leftApp", () => {
  it("is false only on the app's own origin (or before any page loaded)", () => {
    expect(leftApp("http://127.0.0.1:4701/settings?x=1", origin)).toBe(false);
    expect(leftApp("about:blank", origin)).toBe(false);
    expect(leftApp("http://127.0.0.1:4702/", origin)).toBe(true);
    expect(leftApp("http://localhost:4701/", origin)).toBe(true);
    expect(leftApp("https://evil.example/", origin)).toBe(true);
    // Where Chromium ends up after the guard blocked a navigation.
    expect(leftApp("chrome-error://chromewebdata/", origin)).toBe(true);
    expect(leftApp("not a url", origin)).toBe(true);
  });
});

describe("redirectsAway", () => {
  const from = `${origin}/go`;

  it("catches a 3xx whose Location is another origin, absolute or protocol-relative", () => {
    for (const status of [301, 302, 303, 307, 308]) expect(redirectsAway(status, "https://evil.example/x", from, origin), String(status)).toBe(true);
    expect(redirectsAway(302, "//evil.example/x", from, origin)).toBe(true);
    expect(redirectsAway(302, "http://127.0.0.1:9999/", from, origin)).toBe(true);
  });

  it("lets same-origin redirects and other responses through", () => {
    expect(redirectsAway(302, "/login", from, origin)).toBe(false);
    expect(redirectsAway(302, "login?next=/go", from, origin)).toBe(false);
    expect(redirectsAway(302, `${origin}/home`, from, origin)).toBe(false);
    expect(redirectsAway(200, "https://evil.example/", from, origin)).toBe(false);
    expect(redirectsAway(302, undefined, from, origin)).toBe(false);
  });

  it("lets a redirect to a listed origin through, and only to that", () => {
    const allowed = ["https://*.clerk.accounts.dev"];
    expect(redirectsAway(307, "https://app-1.clerk.accounts.dev/v1/client/handshake?x=1", from, origin, allowed)).toBe(false);
    expect(redirectsAway(307, "https://evil.example/?x=.clerk.accounts.dev", from, origin, allowed)).toBe(true);
  });
});

describe("shootApp", () => {
  const trip = (): Trip => ({ strayed: false, shownOutside: 0, usedListed: false });
  /** A page at `url`; `during` happens while the picture is taken. */
  const page = (url: { now: string }, during: () => void = () => undefined) =>
    ({ url: () => url.now, screenshot: async () => (during(), Buffer.from("image")) }) as unknown as Page;

  it("writes the picture of a page that stays on the app, even after an earlier trip", async () => {
    const file = join(tempDir(), "shot.png");
    expect(await shootApp(page({ now: `${origin}/` }), origin, { ...trip(), shownOutside: 1 }, file, true)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("image");
  });

  it("writes nothing when the page is elsewhere, or goes there while the picture is taken", async () => {
    const file = join(tempDir(), "shot.png");
    const at = { now: `${origin}/` };
    expect(await shootApp(page(at, () => (at.now = "https://login.example.com/")), origin, trip(), file, true)).toBe(false);
    expect(await shootApp(page(at), origin, trip(), file, true)).toBe(false);
    // Gone and back again before the check.
    const there = trip();
    expect(await shootApp(page({ now: `${origin}/` }, () => there.shownOutside++), origin, there, file, true)).toBe(false);
    expect(await shootApp(page({ now: `${origin}/` }), origin, { ...trip(), strayed: true }, file, true)).toBe(false);
    expect(existsSync(file)).toBe(false);
  });
});

describe("withoutQueries", () => {
  it("drops the query of any URL or path, and keeps the rest of the text", () => {
    expect(withoutQueries("request failed: GET https://a.test/x?token=1&b=(2) (net::ERR_FAILED)")).toBe("request failed: GET https://a.test/x?... (net::ERR_FAILED)");
    expect(withoutQueries("WebSocket connection to 'wss://a.test/hmr?token=1' failed")).toBe("WebSocket connection to 'wss://a.test/hmr?... failed");
    expect(withoutQueries("could not load /cb?token=1, sorry")).toBe("could not load /cb?... sorry");
    expect(withoutQueries("at http://a.test/#access_token=1")).toBe("at http://a.test/?...");
    expect(withoutQueries(`GET https://a.test/cb?d={"t":"SECRET"} and /cb?it's&token=SECRET or /cb?SECRET`)).toBe("GET https://a.test/cb?... and /cb?... or /cb?...");
    expect(withoutQueries('Navigation to "http://a.test/" is interrupted by another navigation to "http://a.test/?token=1"')).toBe('Navigation to "http://a.test/" is interrupted by another navigation to "http://a.test/?...');
    expect(withoutQueries("Really? Yes: issue #12 (a=b)")).toBe("Really? Yes: issue #12 (a=b)");
  });
});

it("doesn't slow down on a page that logs a huge blob", () => {
  const started = performance.now();
  for (const blob of ["a", "?", "#", "/"]) expect(withoutQueries(blob.repeat(1_000_000)).length).toBeLessThanOrEqual(4004);
  expect(performance.now() - started).toBeLessThan(1000);
});

describe("originListed", () => {
  it("matches an origin exactly: scheme, host and port", () => {
    const list = ["https://login.example.com"];
    expect(originListed("https://login.example.com/a?b", list)).toBe(true);
    expect(originListed("https://LOGIN.example.com/", list)).toBe(true);
    for (const url of ["http://login.example.com/", "https://login.example.com:8443/", "https://a.login.example.com/", "https://example.com/", "about:blank", "nonsense"]) expect(originListed(url, list), url).toBe(false);
  });

  it("matches any subdomain of a wildcard, not the domain itself or one that only ends the same", () => {
    const list = ["https://*.example.com"];
    expect(originListed("https://a.example.com/", list)).toBe(true);
    expect(originListed("https://a.b.example.com/", list)).toBe(true);
    for (const url of ["https://example.com/", "https://badexample.com/", "https://a.example.com.evil.test/", "https://a.example.com@evil.test/", "http://a.example.com/"]) expect(originListed(url, list), url).toBe(false);
  });
});
