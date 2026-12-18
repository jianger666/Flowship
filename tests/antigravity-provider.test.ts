import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  ANTIGRAVITY_PENDING_SESSION_PREFIX,
  ANTIGRAVITY_SESSION_PREFIX,
  getModelCredsForProvider,
  hasModelCredsForProvider,
  isPendingAntigravityAgentId,
  isSameProvider,
  isTaskProviderDangling,
  listProviderOptions,
  migrateProviderSettings,
  providerDisplayName,
  resolveTaskProvider,
  sessionAgentIdLooksAntigravity,
  sessionMatchesProvider,
} from "@/lib/agent-provider";
import {
  extractTrustedAntigravityAuthUrl,
  isTrustedAntigravityAuthUrl,
  parseAgyModelsOutput,
} from "@/lib/server/antigravity-cli";
import {
  ANTIGRAVITY_PROVIDER_ID,
  ANTIGRAVITY_PROVIDER_LABEL,
  CURSOR_PROVIDER_ID,
  defaultModelForProvider,
  isAntigravityProvider,
  type FeAiFlowSettings,
} from "@/lib/types";

describe("antigravity provider core", () => {
  it("identifies antigravity provider id and display name", () => {
    expect(isAntigravityProvider(ANTIGRAVITY_PROVIDER_ID)).toBe(true);
    expect(isAntigravityProvider("cursor")).toBe(false);
    expect(isAntigravityProvider("cp_123")).toBe(false);
    expect(isAntigravityProvider(undefined)).toBe(false);

    expect(
      providerDisplayName({ customProviders: [] }, ANTIGRAVITY_PROVIDER_ID),
    ).toBe(ANTIGRAVITY_PROVIDER_LABEL);
  });

  it("includes antigravity in listProviderOptions alongside cursor and ready custom providers", () => {
    const opts = listProviderOptions({
      customProviders: [
        {
          id: "cp_1",
          name: "OpenAI Proxy",
          baseUrl: ["https:", "", "api.example.com", "v1"].join("/"),
          apiKey: "sk-test",
          format: "openai",
        },
        {
          id: "cp_unready",
          name: "Unconfigured",
          baseUrl: "",
          apiKey: "",
          format: "auto",
        },
      ],
    });
    expect(opts.map((o) => o.value)).toEqual([
      CURSOR_PROVIDER_ID,
      ANTIGRAVITY_PROVIDER_ID,
      "cp_1",
    ]);
  });

  it("preserves antigravity as default provider during migration and never marks it dangling", () => {
    const migrated = migrateProviderSettings({
      provider: ANTIGRAVITY_PROVIDER_ID,
      customProviders: [],
    });
    expect(migrated.provider).toBe(ANTIGRAVITY_PROVIDER_ID);

    expect(
      isTaskProviderDangling(
        { provider: ANTIGRAVITY_PROVIDER_ID },
        { customProviders: [] },
      ),
    ).toBe(false);
    expect(
      isSameProvider(ANTIGRAVITY_PROVIDER_ID, ANTIGRAVITY_PROVIDER_ID),
    ).toBe(true);
    expect(isSameProvider(ANTIGRAVITY_PROVIDER_ID, CURSOR_PROVIDER_ID)).toBe(
      false,
    );
  });

  it("resolves antigravity default model and credentials without requiring apiKey", () => {
    const settings: Pick<
      FeAiFlowSettings,
      "apiKey" | "defaultModel" | "antigravityDefaultModel" | "customProviders" | "provider"
    > = {
      apiKey: "",
      defaultModel: { id: "cursor-model" },
      antigravityDefaultModel: { id: "gemini-2.5-pro" },
      customProviders: [],
      provider: ANTIGRAVITY_PROVIDER_ID,
    };
    expect(
      defaultModelForProvider(settings, ANTIGRAVITY_PROVIDER_ID),
    ).toEqual({ id: "gemini-2.5-pro" });
    expect(
      defaultModelForProvider(
        { defaultModel: { id: "x" }, customProviders: [] },
        ANTIGRAVITY_PROVIDER_ID,
      ),
    ).toEqual({ id: "" });

    expect(
      hasModelCredsForProvider(
        settings as FeAiFlowSettings,
        ANTIGRAVITY_PROVIDER_ID,
      ),
    ).toBe(true);
    expect(
      getModelCredsForProvider(
        settings as FeAiFlowSettings,
        ANTIGRAVITY_PROVIDER_ID,
      ),
    ).toEqual({
      apiKey: "",
    });
    expect(
      getModelCredsForProvider(
        {
          ...(settings as FeAiFlowSettings),
          antigravityPath: "/custom/bin/agy",
        },
        ANTIGRAVITY_PROVIDER_ID,
      ),
    ).toEqual({
      apiKey: "",
      antigravityPath: "/custom/bin/agy",
    });

    const taskModeOpts = listProviderOptions(
      { customProviders: [] },
      { excludeAntigravity: true },
    );
    expect(taskModeOpts.map((o) => o.value)).toEqual([CURSOR_PROVIDER_ID]);

    const taskModeKeepingBound = listProviderOptions(
      { customProviders: [] },
      { excludeAntigravity: true, keepProviderId: ANTIGRAVITY_PROVIDER_ID },
    );
    expect(taskModeKeepingBound.map((o) => o.value)).toEqual([
      CURSOR_PROVIDER_ID,
      ANTIGRAVITY_PROVIDER_ID,
    ]);
  });

  it("matches agy: session anchor to antigravity provider", () => {
    const agySession = `${ANTIGRAVITY_SESSION_PREFIX}conv_abc123`;
    expect(sessionAgentIdLooksAntigravity(agySession)).toBe(true);
    expect(sessionAgentIdLooksAntigravity("pi:abc")).toBe(false);
    expect(sessionAgentIdLooksAntigravity("cursor-uuid")).toBe(false);

    expect(sessionMatchesProvider(agySession, ANTIGRAVITY_PROVIDER_ID)).toBe(
      true,
    );
    expect(sessionMatchesProvider(agySession, CURSOR_PROVIDER_ID)).toBe(false);
    expect(sessionMatchesProvider(agySession, "cp_1")).toBe(false);
    expect(sessionMatchesProvider("pi:abc", ANTIGRAVITY_PROVIDER_ID)).toBe(
      false,
    );
    expect(
      sessionMatchesProvider("cursor-uuid", ANTIGRAVITY_PROVIDER_ID),
    ).toBe(false);

    expect(
      resolveTaskProvider(
        { sessionAgentId: agySession },
        { customProviders: [] },
      ),
    ).toBe(ANTIGRAVITY_PROVIDER_ID);
  });
});

describe("antigravity CLI parsers and auth URL guard", () => {
  it("parses JSON array, JSON object, and plain-text output from agy models", () => {
    const fromJsonArr = parseAgyModelsOutput(
      JSON.stringify([
        { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
        { slug: "claude-sonnet-4", displayName: "Claude Sonnet 4" },
      ]),
    );
    expect(fromJsonArr).toEqual([
      { id: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro" },
      { id: "claude-sonnet-4", displayName: "Claude Sonnet 4" },
    ]);

    const fromJsonObj = parseAgyModelsOutput(
      JSON.stringify({
        models: [{ id: "gemini-2.5-flash" }],
      }),
    );
    expect(fromJsonObj).toEqual([
      { id: "gemini-2.5-flash", displayName: "gemini-2.5-flash" },
    ]);

    const fromTable = parseAgyModelsOutput(
      [
        "MODEL                 DESCRIPTION",
        "-----                 -----------",
        "gemini-2.5-pro        Gemini 2.5 Pro (Recommended)",
        "claude-sonnet-4       Claude Sonnet 4",
        "gemini-2.5-pro        Duplicate ignored",
      ].join("\n"),
    );
    expect(fromTable).toEqual([
      { id: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro (Recommended)" },
      { id: "claude-sonnet-4", displayName: "Claude Sonnet 4" },
    ]);
  });

  it("allows only trusted https Google/Antigravity OAuth URLs", () => {
    const mk = (proto: string, host: string, path: string) =>
      `${proto}//${host}${path}`;
    expect(
      isTrustedAntigravityAuthUrl(mk("https:", "accounts.google.com", "/o/oauth2/v2/auth")),
    ).toBe(true);
    expect(
      isTrustedAntigravityAuthUrl(mk("https:", "antigravity.google", "/auth/callback")),
    ).toBe(true);
    expect(
      isTrustedAntigravityAuthUrl(mk("https:", "oauth2.googleapis.com", "/device")),
    ).toBe(true);

    expect(
      isTrustedAntigravityAuthUrl(mk("http:", "accounts.google.com", "/o/oauth2/v2/auth")),
    ).toBe(false);
    expect(
      isTrustedAntigravityAuthUrl(mk("https:", "accounts.google.com.evil.example", "/")),
    ).toBe(false);
    expect(isTrustedAntigravityAuthUrl("not-a-url")).toBe(false);
  });

  it("extracts and sanitizes only trusted auth URLs from agy login output", () => {
    const mk = (proto: string, host: string, p: string) => `${proto}//${host}${p}`;
    const trusted = mk("https:", "accounts.google.com", "/o/oauth2/v2/auth?code=123");
    const untrusted = mk("https:", "evil.example", "/phish?x=1");
    const insecure = mk("http:", "accounts.google.com", "/insecure");

    expect(extractTrustedAntigravityAuthUrl(`Open (${trusted}).`)).toBe(trusted);
    expect(extractTrustedAntigravityAuthUrl(`Visit "${trusted}";`)).toBe(trusted);
    expect(extractTrustedAntigravityAuthUrl(`See ${untrusted}.`)).toBeNull();
    expect(extractTrustedAntigravityAuthUrl(`See ${insecure}`)).toBeNull();
  });

  it("identifies pending placeholder agy session ids and rejects request-supplied binaryPath in route", () => {
    expect(isPendingAntigravityAgentId(`${ANTIGRAVITY_PENDING_SESSION_PREFIX}abc`)).toBe(true);
    expect(isPendingAntigravityAgentId(`${ANTIGRAVITY_SESSION_PREFIX}conv_real`)).toBe(false);
    expect(isPendingAntigravityAgentId(undefined)).toBe(false);

    const routeSrc = readFileSync(
      path.resolve(import.meta.dirname, "../src/app/api/system/antigravity-cli/route.ts"),
      "utf8",
    );
    expect(routeSrc).not.toContain('searchParams.get("binaryPath")');
    expect(routeSrc).not.toContain("body.binaryPath");
  });
});
