import { describe, expect, it } from "vitest";

import { createIsAppUrl } from "../electron-app/browser/app-origin.mjs";
import { NetFilterError, URL_REGEX_MAX_QUANTIFIER, compileUrlRegex, validateUrlRegexSource } from "../electron-app/browser/net-filter.mjs";
import { REDACT_WINDOW_CHARS, REDACTED_TEXT, redactAndClip, redactSensitiveText } from "../electron-app/browser/text-redact.mjs";
import { checkUrl, normalizeAiUrl, resolveUserInput } from "../electron-app/browser/url-policy.mjs";
import { redactSensitiveText as serverRedactSensitiveText } from "../src/lib/server/browser/redact-text";

describe("Round 48 / Batch 49 fixes", () => {
  describe("P1-1: text-redact.mjs redactAndClip window sizing & shrink safety", () => {
    it("supports maxChars larger than REDACT_WINDOW_CHARS (e.g. NET_BODY_MAX = 20_000) and redacts secrets near boundary", () => {
      const secret = `ghp_${"A1b2C3d4E5".repeat(3)}`;
      const prefix = "x".repeat(19_990);
      const raw = `${prefix}${secret} ${"y".repeat(5000)}`;
      const res = redactAndClip(raw, 20_000);

      expect(res.truncated).toBe(true);
      expect(res.text.length).toBe(20_000);
      expect(res.text).not.toContain("ghp_");
      expect(res.text).toContain(REDACTED_TEXT);
    });

    it("expands window when redaction shrinks text so a boundary-straddling secret is never leaked", () => {
      const pem = `-----BEGIN RSA PRIVATE KEY-----\n${"M".repeat(12_000)}\n-----END RSA PRIVATE KEY-----`;
      const gapLen = REDACT_WINDOW_CHARS - pem.length - 10;
      const jwt = `eyJhbGciOiJIUzI1NiJ9.${"a".repeat(40)}.sig1234567890`;
      const raw = `${pem}${"a".repeat(gapLen)}${jwt}${"z".repeat(4000)}`;

      const res = redactAndClip(raw, 8000);
      expect(res.text).not.toContain("eyJhbGci");
      expect(res.text).not.toContain("sig1234567890");
      expect(res.text).toContain(REDACTED_TEXT);
    });
  });

  describe("P1-2: net-filter.mjs quantifier parsing & upper-bound enforcement", () => {
    it("rejects nested quantifiers with 6+ digit braces that previously bypassed readQuantifier", () => {
      expect(() => validateUrlRegexSource("(a+){100000}")).toThrow(NetFilterError);
      expect(() => validateUrlRegexSource("(a|aa){1000000}")).toThrow(NetFilterError);
      expect(() => compileUrlRegex(`a{${URL_REGEX_MAX_QUANTIFIER + 1}}`)).toThrow(NetFilterError);
      expect(() => compileUrlRegex(`a{1,${URL_REGEX_MAX_QUANTIFIER + 1}}`)).toThrow(NetFilterError);
    });

    it("counts wide bounded quantifiers toward complexity limit while allowing normal bounded quantifiers", () => {
      expect(() => validateUrlRegexSource("a{0,50}b{0,50}c{0,50}d{0,50}")).toThrow(NetFilterError);
      expect(() => compileUrlRegex("[0-9a-f]{32}")).not.toThrow();
      expect(() => compileUrlRegex("api/v[0-9]{1,3}/items")).not.toThrow();
    });
  });

  describe("P2-1: KEY_VALUE_RE strict already-redacted check (client & server parity)", () => {
    it("redacts credential fields whose value only partially contains REDACTED_TEXT", () => {
      const cases = [
        `token=plain_head_${REDACTED_TEXT}`,
        `password="prefix-${REDACTED_TEXT}-secret123"`,
        `api_key="${["https:", "", `${REDACTED_TEXT}@host.test`, "real-secret-part"].join("/")}"`,
        `authorization="Bearer ${REDACTED_TEXT} leaked_extra"`,
      ];
      for (const input of cases) {
        const clientOut = redactSensitiveText(input);
        const serverOut = serverRedactSensitiveText(input);
        expect(clientOut, input).toBe(serverOut);
        expect(clientOut, input).not.toContain("plain_head_");
        expect(clientOut, input).not.toContain("secret123");
        expect(clientOut, input).not.toContain("real-secret-part");
        expect(clientOut, input).not.toContain("leaked_extra");
      }
    });

    it("stays idempotent for already-redacted values and scheme-prefixed auth headers", () => {
      const already = [
        `token=${REDACTED_TEXT}`,
        `"password":"${REDACTED_TEXT}"`,
        `"authorization":"Bearer ${REDACTED_TEXT}"`,
        `"authorization":"Token ${REDACTED_TEXT}"`,
      ];
      for (const input of already) {
        expect(redactSensitiveText(input)).toBe(input);
        expect(serverRedactSensitiveText(input)).toBe(input);
      }
    });
  });

  describe("P2-2: app-origin ws/wss detection & url-policy HOST_PORT / protocol-relative loopback", () => {
    it("recognizes ws: and wss: URLs pointing to app loopback ports", () => {
      const isAppUrl = createIsAppUrl(() => 9999);
      expect(isAppUrl(["ws:", "", "127.0.0.1:9999", "ws"].join("/"))).toBe(true);
      expect(isAppUrl(["wss:", "", "localhost:8876", "socket"].join("/"))).toBe(true);
      expect(isAppUrl(["ws:", "", "[::1]:8676", "hmr"].join("/"))).toBe(true);
      expect(isAppUrl(["ws:", "", "localhost:3000", "dev"].join("/"))).toBe(false);
    });

    it("does not rewrite known non-HTTP schemes with numeric bodies into https:// host:port", () => {
      for (const bad of ["javascript:123", "file:8080", "data:80", "about:123", "chrome:9222", "ws:8876"]) {
        expect(normalizeAiUrl(bad), bad).toBe(bad);
        expect(checkUrl(normalizeAiUrl(bad)).ok, bad).toBe(false);
        expect(resolveUserInput(bad).ok, bad).toBe(false);
      }
      expect(normalizeAiUrl("localhost:3000")).toBe(["http:", "", "localhost:3000"].join("/"));
      expect(normalizeAiUrl("example.test:8443/p")).toBe(["https:", "", "example.test:8443", "p"].join("/"));
    });

    it("resolves protocol-relative loopback URLs (including IPv6) with http:// instead of https://", () => {
      expect(normalizeAiUrl("//localhost:3000/app")).toBe(["http:", "", "localhost:3000", "app"].join("/"));
      expect(normalizeAiUrl("//[::1]:3000/app")).toBe(["http:", "", "[::1]:3000", "app"].join("/"));
      expect(normalizeAiUrl("//127.0.0.1:5173/")).toBe(["http:", "", "127.0.0.1:5173", ""].join("/"));
      expect(normalizeAiUrl("//example.test/x")).toBe(["https:", "", "example.test", "x"].join("/"));
    });
  });
});
