import { describe, expect, it } from "vitest";
import { leftApp, originListed, redirectsAway } from "./browser.js";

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
