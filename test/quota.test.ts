import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reduceQuotaRead, STALE_QUOTA_AGE_MS } from "../app/src/quota";
import { parseClaudeSwapAccounts } from "../src/core/claude-swap-quota";
import { codexAccountId } from "../src/core/codexbar-accounts";
import type { DiagnosticRecord } from "../src/core/diagnostics";
import {
  buildQuotaExecPath,
  CODEXBAR_BINARY_CANDIDATES,
  CODEXBAR_PROVIDER_ARGS,
  createQuotaCollector,
  QUOTA_EXEC_TIMEOUT_MS,
  QUOTA_POLL_INTERVAL_MS,
  type QuotaCollectorDependencies,
  type QuotaExec,
  type QuotaExecResult,
} from "../src/core/quota";
import { parseQuotaSnapshot } from "../src/quota-snapshot";

const fixture = (name: string): string => readFileSync(join(import.meta.dir, "fixtures", "quota", name), "utf8");

const NOW = "2026-08-19T18:00:00.000Z";

const healthyClaudeSwap = (): string => {
  const source = JSON.parse(fixture("claude-swap-accounts.json"));
  for (const account of source.accounts) {
    if (account.usageStatus !== "ok") {
      account.usageStatus = "ok";
      account.usage = account.lastGoodUsage;
      account.usageFetchedAt = account.lastGoodFetchedAt;
    }
  }
  return JSON.stringify(source);
};

const widgetSnapshot = (generatedAt: string): string =>
  JSON.stringify({
    generatedAt,
    entries: [
      {
        provider: "alibabatokenplan",
        primary: null,
        secondary: { windowMinutes: 10080, usedPercent: 55, resetsAt: "2026-08-27T21:36:00Z" },
        tertiary: null,
      },
    ],
  });

// Keyed by the CodexBar --provider argument the collector spawns (qwen maps to alibabatokenplan, agy maps to antigravity).
const FIXTURE_BY_PROVIDER: Record<string, string> = {
  claude: "codexbar-claude.json",
  codex: "codexbar-codex.json",
  kimi: "codexbar-kimi.json",
  zai: "codexbar-zai.json",
  alibabatokenplan: "codexbar-qwen.json",
  antigravity: "codexbar-antigravity.json",
};
const ALL_PROVIDERS = ["claude", "codex", "kimi", "qwen", "agy", "zai"] as const;

describe("createQuotaCollector", () => {
  let tempDir: string;
  let quotaPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "dealerboard-quota-"));
    quotaPath = join(tempDir, "quota-snapshot.json");
  });

  // The widget fallback must never read the real machine's CodexBar snapshot.
  const widgetPath = (dir: string): string => join(dir, "widget-snapshot.json");

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  type RawResponse = QuotaExecResult;

  type Harness = {
    deps: QuotaCollectorDependencies;
    calls: string[][];
    timeouts: number[];
    claudeSwapCalls: string[][];
    claudeSwapTimeouts: number[];
    diagnostics: DiagnosticRecord[];
    fail: (...providers: string[]) => void;
    heal: (...providers: string[]) => void;
    omit: (...providers: string[]) => void;
    respondRaw: (provider: string, response: RawResponse) => void;
    failClaudeSwap: () => void;
    healClaudeSwap: () => void;
    setClaudeSwap: (body: string) => void;
    throwOnce: (provider: string) => void;
    writes: () => string[];
  };

  const makeHarness = (
    options: { binaryPresent?: boolean; claudeSwapBinaryPresent?: boolean; files?: Record<string, string> } = {},
    overrides: Partial<QuotaCollectorDependencies> = {},
  ): Harness => {
    const calls: string[][] = [];
    const timeouts: number[] = [];
    const claudeSwapCalls: string[][] = [];
    const claudeSwapTimeouts: number[] = [];
    const diagnostics: DiagnosticRecord[] = [];
    const writes: string[] = [];
    const failures = new Set<string>();
    const omissions = new Set<string>();
    const throwers = new Set<string>();
    // A rejecting exec cannot abort a pass — probe's catch-all contains exec
    // rejections — so an armed throwOnce detonates at the designated
    // provider's next now() stamp instead: pollProvider takes that stamp
    // outside every try/catch, so the throw reaches pollNow's catch and
    // models the unexpected mid-loop abort the collector must survive.
    let abortAtNextStamp = false;
    const raw = new Map<string, RawResponse>();
    let claudeSwapFailed = false;
    let claudeSwapBody = healthyClaudeSwap();
    // Harness controls (fail/heal/omit/respondRaw) speak contract keys; the
    // spawn args carry CodexBar's --provider argument (qwen ≠ alibabatokenplan).
    const contractKeyByArg: Record<string, string> = Object.fromEntries(
      Object.entries(CODEXBAR_PROVIDER_ARGS).map(([key, arg]) => [arg, key]),
    );
    const execSpy: QuotaExec = (args, timeoutMs) => {
      calls.push(args);
      timeouts.push(timeoutMs);
      const arg = args[2] ?? "";
      const provider = contractKeyByArg[arg] ?? arg;
      if (throwers.delete(provider)) {
        abortAtNextStamp = true;
      }
      const override = raw.get(provider);
      if (override !== undefined) {
        return Promise.resolve(override);
      }
      if (failures.has(provider)) {
        return Promise.resolve({ exitCode: 1, stdout: "" });
      }
      if (omissions.has(provider)) {
        return Promise.resolve({ exitCode: 0, stdout: "[]" });
      }
      const name = FIXTURE_BY_PROVIDER[arg];
      return Promise.resolve({ exitCode: 0, stdout: name === undefined ? "[]" : fixture(name) });
    };
    const claudeSwapExec: QuotaExec = (args, timeoutMs) => {
      claudeSwapCalls.push(args);
      claudeSwapTimeouts.push(timeoutMs);
      return Promise.resolve(
        claudeSwapFailed ? { exitCode: 1, stdout: "private failure text" } : { exitCode: 0, stdout: claudeSwapBody },
      );
    };
    const binaryPresent = options.binaryPresent ?? true;
    const claudeSwapBinaryPresent = options.claudeSwapBinaryPresent ?? true;
    const deps: QuotaCollectorDependencies = {
      quotaSnapshotPath: quotaPath,
      widgetSnapshotPath: widgetPath(tempDir),
      fileExists: (path) => (path.endsWith("/cswap") ? claudeSwapBinaryPresent : binaryPresent),
      // No binary → no injected exec either: resolution must report "absent"
      // without ever spawning.
      ...(binaryPresent ? { exec: execSpy } : {}),
      ...(claudeSwapBinaryPresent ? { claudeSwapExec } : {}),
      readFile: (path) => Promise.resolve(options.files?.[path] ?? null),
      now: () => {
        if (abortAtNextStamp) {
          abortAtNextStamp = false;
          throw new Error("harness: abort at the designated provider's stamp");
        }
        return NOW;
      },
      writeFile: (_path, payload) => {
        writes.push(payload);
      },
      diagnostics: (record) => {
        diagnostics.push(record);
      },
      ...overrides,
    };
    return {
      deps,
      calls,
      timeouts,
      diagnostics,
      fail: (...providers) => {
        for (const provider of providers) {
          failures.add(provider);
        }
      },
      heal: (...providers) => {
        for (const provider of providers) {
          failures.delete(provider);
        }
      },
      omit: (...providers) => {
        for (const provider of providers) {
          omissions.add(provider);
        }
      },
      respondRaw: (provider, response) => {
        raw.set(provider, response);
      },
      claudeSwapCalls,
      claudeSwapTimeouts,
      failClaudeSwap: () => {
        claudeSwapFailed = true;
      },
      healClaudeSwap: () => {
        claudeSwapFailed = false;
      },
      setClaudeSwap: (body) => {
        claudeSwapBody = body;
      },
      throwOnce: (provider) => {
        throwers.add(provider);
      },
      writes: () => writes,
    };
  };

  test("publishes a successful Codex peer when the batch exits nonzero", async () => {
    const harness = makeHarness();
    harness.respondRaw("codex", { exitCode: 0, stdout: fixture("codexbar-accounts.json") });
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    const before = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null"));
    harness.respondRaw("codex", { exitCode: 1, stdout: fixture("codexbar-accounts-partial.json") });
    await collector.pollNow();
    const after = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null"));
    const failedId = codexAccountId("synthetic-b");
    const oldFailed = before.providers.codex?.accounts.find((a) => a.id === failedId);
    if (oldFailed === undefined) throw new Error("expected retained Codex peer");
    expect(after.providers.codex?.accounts.find((a) => a.id === failedId)).toEqual({
      ...oldFailed,
      unavailable: true,
      issue: "unavailable",
    });
    expect(after.providers.codex?.accounts.find((a) => a.id === codexAccountId("synthetic-a"))).toMatchObject({
      percentRemaining: 60,
      fetchedAt: "2026-09-08T18:02:00.000Z",
      issue: null,
    });
  });

  test.each([
    { name: "empty failure", exitCode: 1, stdout: "[]" },
    { name: "invalid JSON", exitCode: 0, stdout: "{" },
    { name: "truncated inventory", exitCode: 0, stdout: fixture("codexbar-accounts.json").slice(0, -8) },
    {
      name: "timeout with partial stdout",
      exitCode: 0,
      stdout: fixture("codexbar-accounts-partial.json"),
      timedOut: true,
    },
    { name: "timeout with complete stdout", exitCode: 1, stdout: fixture("codexbar-accounts.json"), timedOut: true },
  ])("failed Codex inventory retains measurements and collection age: $name", async (response) => {
    let current = NOW;
    const harness = makeHarness({}, { now: () => current });
    harness.respondRaw("codex", { exitCode: 0, stdout: fixture("codexbar-accounts.json") });
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    const before = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex;
    if (before === undefined) throw new Error("expected Codex group");
    current = "2026-09-08T18:04:00.000Z";
    harness.respondRaw("codex", response);
    await collector.pollNow();
    await collector.pollNow();
    const after = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex;
    expect(after).toEqual({
      ...before,
      accounts: before?.accounts.map((a) => ({ ...a, unavailable: true, issue: "unavailable" })),
    });
    expect(
      harness.diagnostics.filter((d) => d.provider === "codex" && d.code === "quota_accounts_failed"),
    ).toHaveLength(1);
  });

  test("aborting after new Codex IDs does not advance labels, measurements, or diagnostic transitions", async () => {
    const harness = makeHarness();
    const initial = JSON.parse(fixture("codexbar-accounts.json")) as Array<Record<string, unknown>>;
    harness.respondRaw("codex", { exitCode: 0, stdout: JSON.stringify(initial.slice(0, 1)) });
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    const before = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex;
    harness.respondRaw("codex", { exitCode: 1, stdout: fixture("codexbar-accounts-partial.json") });
    harness.throwOnce("kimi");
    await collector.pollNow();
    expect(harness.writes()).toHaveLength(1);
    expect(
      harness.diagnostics.filter((d) => d.code === "quota_accounts_failed" && d.provider === "codex"),
    ).toHaveLength(0);
    harness.respondRaw("codex", { exitCode: 1, stdout: "" });
    await collector.pollNow();
    const after = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex;
    expect(after?.accounts).toEqual(before?.accounts.map((a) => ({ ...a, unavailable: true, issue: "unavailable" })));
    expect(
      harness.diagnostics.filter((d) => d.code === "quota_accounts_failed" && d.provider === "codex"),
    ).toHaveLength(1);
    initial[1] = { ...initial[1], account: "synthetic-c" };
    harness.respondRaw("codex", { exitCode: 0, stdout: JSON.stringify(initial) });
    await collector.pollNow();
    expect(
      parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex?.accounts.find(
        (a) => a.id === codexAccountId("synthetic-c"),
      )?.label,
    ).toBe("2");
  });

  test("publication failure followed by a failed read retains only the published state", async () => {
    const harness = makeHarness();
    const publish = harness.deps.writeFile;
    let failWrite = false;
    harness.deps.writeFile = (path, payload) => {
      if (failWrite) throw new Error("private write failure");
      publish?.(path, payload);
    };
    harness.respondRaw("codex", { exitCode: 0, stdout: fixture("codexbar-accounts.json") });
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    const before = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null"));
    failWrite = true;
    harness.respondRaw("codex", { exitCode: 1, stdout: fixture("codexbar-accounts-partial.json") });
    await collector.pollNow();
    expect(harness.writes()).toHaveLength(1);
    expect(
      harness.diagnostics.filter((d) => d.code === "quota_accounts_failed" && d.provider === "codex"),
    ).toHaveLength(0);
    failWrite = false;
    harness.respondRaw("codex", { exitCode: 1, stdout: "" });
    await collector.pollNow();
    const after = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null"));
    expect(after.providers.codex?.accounts).toEqual(
      before.providers.codex?.accounts.map((a) => ({ ...a, unavailable: true, issue: "unavailable" })),
    );
    const published = JSON.stringify([harness.writes(), harness.diagnostics]);
    for (const privateText of [
      "synthetic-a",
      "synthetic-b",
      "synthetic-private-error",
      "private write failure",
      "@example.invalid",
      "Ignored Corp",
    ])
      expect(published).not.toContain(privateText);
  });

  test("binary disappearance retains both groups without an ambient Claude call", async () => {
    const harness = makeHarness({}, { fileExists: () => false });
    harness.respondRaw("codex", { exitCode: 0, stdout: fixture("codexbar-accounts.json") });
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    const before = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null"));
    delete harness.deps.exec;
    delete harness.deps.claudeSwapExec;
    const callCount = harness.calls.length;
    await collector.pollNow();
    const after = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null"));
    for (const provider of ["claude", "codex"] as const) {
      expect(after.providers[provider]?.accounts).toEqual(
        before.providers[provider]?.accounts.map((a) => ({ ...a, issue: "unavailable", unavailable: true })),
      );
      expect(after.providers[provider]?.fetchedAt).toBe(before.providers[provider]?.fetchedAt);
    }
    expect(harness.calls).toHaveLength(callCount);
    expect(
      harness.diagnostics
        .filter((d) => d.code === "quota_accounts_failed")
        .map((d) => d.provider)
        .sort(),
    ).toEqual(["claude", "codex"]);
  });

  test("duplicate and missing-ID records cannot overwrite peers or refresh inventory liveness", async () => {
    let current = NOW;
    const harness = makeHarness({}, { now: () => current });
    harness.respondRaw("codex", { exitCode: 0, stdout: fixture("codexbar-accounts.json") });
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    const before = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex;
    const source = JSON.parse(fixture("codexbar-accounts-partial.json"));
    current = "2026-09-08T18:04:00.000Z";
    harness.respondRaw("codex", { exitCode: 0, stdout: JSON.stringify([source[0], source[0], source[1]]) });
    await collector.pollNow();
    let codex = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex;
    expect(codex?.accounts).toEqual(before?.accounts.map((a) => ({ ...a, issue: "unavailable", unavailable: true })));
    delete source[1].account;
    harness.respondRaw("codex", { exitCode: 0, stdout: JSON.stringify(source) });
    await collector.pollNow();
    codex = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex;
    expect(codex?.fetchedAt).toBe(NOW);
    expect(codex?.accounts).toHaveLength(2);
    expect(codex?.accounts.find((a) => a.id === codexAccountId("synthetic-a"))).toMatchObject({
      percentRemaining: 60,
      issue: null,
    });
    expect(codex?.accounts.find((a) => a.id === codexAccountId("synthetic-b"))).toMatchObject({
      percentRemaining: 10,
      issue: "unavailable",
    });
    expect(harness.diagnostics.filter((d) => d.provider === "codex")).toHaveLength(1);
  });

  test("cached anonymous Codex reads keep source age and become stale through the reducer", async () => {
    const fetchedAt = "2026-09-08T18:00:00.000Z";
    const sourceMs = Date.parse(fetchedAt);
    let currentMs = sourceMs + QUOTA_POLL_INTERVAL_MS;
    const harness = makeHarness({}, { now: () => new Date(currentMs).toISOString() });
    const source = JSON.parse(fixture("codexbar-codex.json"));
    source[0].usage.updatedAt = fetchedAt;
    harness.respondRaw("codex", { exitCode: 0, stdout: JSON.stringify(source) });
    const collector = createQuotaCollector(harness.deps);
    for (let pass = 1; pass <= 4; pass++) {
      await collector.pollNow();
      const contents = harness.writes().at(-1) ?? "null";
      const snapshot = parseQuotaSnapshot(JSON.parse(contents));
      expect(snapshot.providers.codex).toMatchObject({ fetchedAt, unavailable: false, accounts: [] });
      expect(snapshot.providers.codex?.history).toEqual(
        Array.from({ length: pass }, () => ({ fetchedAt, fractionRemaining: 0.7 })),
      );
      expect(
        reduceQuotaRead({ contents, mtimeMs: currentMs }, currentMs).find((p) => p.provider === "codex"),
      ).toMatchObject({ fetchedAtMs: sourceMs, state: currentMs - sourceMs > STALE_QUOTA_AGE_MS ? "stale" : "ok" });
      for (const provider of ["kimi", "zai", "qwen"] as const) {
        expect(snapshot.providers[provider]?.fetchedAt).toBe(new Date(currentMs).toISOString());
      }
      currentMs += QUOTA_POLL_INTERVAL_MS;
    }
    expect(harness.diagnostics).toEqual([]);
  });

  test.each(["cold", "ambient", "named"] as const)(
    "anonymous success plus error is unavailable and retains last-good %s state",
    async (initial) => {
      const harness = makeHarness();
      const collector = createQuotaCollector(harness.deps);
      if (initial !== "cold") {
        if (initial === "named") {
          harness.respondRaw("codex", { exitCode: 0, stdout: fixture("codexbar-accounts.json") });
        }
        await collector.pollNow();
      }
      const before =
        initial === "cold"
          ? undefined
          : parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex;
      const source = JSON.parse(fixture("codexbar-codex.json"));
      source[0].usage.extraRateWindows[0].window.usedPercent = 1;
      source.push({ provider: "codex", error: { code: 1, kind: "provider", message: "private anonymous error" } });
      harness.respondRaw("codex", { exitCode: 1, stdout: JSON.stringify(source) });
      await collector.pollNow();
      await collector.pollNow();
      const contents = harness.writes().at(-1) ?? "null";
      const after = parseQuotaSnapshot(JSON.parse(contents)).providers.codex;
      if (initial === "cold") {
        expect(after).toMatchObject({
          unavailable: true,
          fetchedAt: null,
          percentRemaining: null,
          history: [],
          accounts: [],
        });
      } else {
        if (before === undefined) throw new Error("expected last-good Codex publication");
        if (initial === "ambient") {
          expect(after).toEqual({ ...before, unavailable: true });
        } else {
          expect(after).toEqual({
            ...before,
            accounts: before.accounts.map((account) => ({ ...account, unavailable: true, issue: "unavailable" })),
          });
        }
      }
      const panel = reduceQuotaRead({ contents, mtimeMs: Date.parse(NOW) }, Date.parse(NOW)).find(
        (p) => p.provider === "codex",
      );
      if (initial === "named") expect(panel?.accounts.every((account) => account.state === "unavailable")).toBe(true);
      else expect(panel?.state).toBe("unavailable");
      expect(harness.diagnostics.filter((record) => record.provider === "codex")).toEqual([
        { timestamp: NOW, component: "quota", code: "quota_accounts_failed", provider: "codex" },
      ]);
      expect(JSON.stringify([contents, harness.diagnostics])).not.toContain("private anonymous error");
    },
  );

  test("anonymous and widget readings cannot rescue named Codex rows, including a lone account", async () => {
    const widget = JSON.stringify({
      generatedAt: NOW,
      entries: [
        { provider: "codex", primary: { windowMinutes: 300, usedPercent: 1 }, secondary: null, tertiary: null },
      ],
    });
    const harness = makeHarness({ files: { [widgetPath(tempDir)]: widget } });
    const source = JSON.parse(fixture("codexbar-accounts.json"));
    harness.respondRaw("codex", { exitCode: 0, stdout: JSON.stringify(source.slice(0, 1)) });
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    harness.respondRaw("codex", { exitCode: 0, stdout: fixture("codexbar-codex.json") });
    await collector.pollNow();
    const codex = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex;
    expect(codex).toMatchObject({ percentRemaining: null, weeklyPercentRemaining: null, history: [] });
    expect(codex?.accounts).toHaveLength(1);
    expect(codex?.accounts[0]).toMatchObject({
      percentRemaining: 80,
      issue: "unavailable",
      fetchedAt: "2026-09-08T18:00:00.000Z",
    });
  });

  test("complete Codex removal and empty inventory clear grouping, allowing later ambient fallback", async () => {
    const harness = makeHarness();
    const source = JSON.parse(fixture("codexbar-accounts.json"));
    harness.respondRaw("codex", { exitCode: 0, stdout: JSON.stringify(source) });
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    const before = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex;
    harness.respondRaw("codex", { exitCode: 0, stdout: JSON.stringify(source.slice(1)) });
    await collector.pollNow();
    expect(parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex?.accounts).toEqual(
      before?.accounts.filter((a) => a.id === codexAccountId("synthetic-b")),
    );
    harness.respondRaw("codex", { exitCode: 0, stdout: "[]" });
    await collector.pollNow();
    expect(parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex).toBeUndefined();
    harness.respondRaw("codex", { exitCode: 0, stdout: fixture("codexbar-codex.json") });
    await collector.pollNow();
    expect(parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex).toMatchObject({
      accounts: [],
      percentRemaining: 70,
    });
  });

  test("restart preserves Codex labels, source timestamps, and failed diagnostic state", async () => {
    const harness = makeHarness();
    harness.respondRaw("codex", { exitCode: 0, stdout: fixture("codexbar-accounts.json") });
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    harness.respondRaw("codex", { exitCode: 1, stdout: fixture("codexbar-accounts-partial.json") });
    await collector.pollNow();
    const seed = harness.writes().at(-1) ?? "null";
    const restarted = makeHarness({ files: { [quotaPath]: seed } });
    restarted.respondRaw("codex", { exitCode: 1, stdout: "" });
    const nextCollector = createQuotaCollector(restarted.deps);
    await nextCollector.pollNow();
    const previous = parseQuotaSnapshot(JSON.parse(seed)).providers.codex;
    const after = parseQuotaSnapshot(JSON.parse(restarted.writes().at(-1) ?? "null")).providers.codex;
    expect(after?.accounts).toEqual(previous?.accounts.map((a) => ({ ...a, issue: "unavailable", unavailable: true })));
    expect(restarted.diagnostics.filter((d) => d.provider === "codex")).toEqual([]);
    const source = JSON.parse(fixture("codexbar-accounts.json"));
    source.push({ ...source[0], account: "synthetic-c" });
    restarted.respondRaw("codex", { exitCode: 0, stdout: JSON.stringify(source.reverse()) });
    await nextCollector.pollNow();
    const recovered = parseQuotaSnapshot(JSON.parse(restarted.writes().at(-1) ?? "null")).providers.codex;
    for (const row of previous?.accounts ?? [])
      expect(recovered?.accounts.find((a) => a.id === row.id)?.label).toBe(row.label);
    expect(recovered?.accounts.find((a) => a.id === codexAccountId("synthetic-c"))?.label).toBe("3");
  });

  test("partial union overflow keeps the published eight accounts and emits one sanitized transition", async () => {
    const harness = makeHarness();
    const source = JSON.parse(fixture("codexbar-accounts.json"))[0];
    harness.respondRaw("codex", {
      exitCode: 0,
      stdout: JSON.stringify(Array.from({ length: 8 }, (_, index) => ({ ...source, account: `synthetic-${index}` }))),
    });
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    const before = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex;
    harness.respondRaw("codex", { exitCode: 1, stdout: JSON.stringify([{ ...source, account: "synthetic-new" }]) });
    await collector.pollNow();
    await collector.pollNow();
    const after = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex;
    expect(after?.accounts).toEqual(before?.accounts.map((a) => ({ ...a, issue: "unavailable", unavailable: true })));
    expect(after?.fetchedAt).toBe(before?.fetchedAt);
    expect(harness.diagnostics.filter((d) => d.provider === "codex")).toHaveLength(1);
  });

  test("Claude account errors retain omitted peers, update activity, and preserve specific issues through transport failure", async () => {
    let current = NOW;
    const harness = makeHarness({}, { now: () => current });
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    const before = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.claude;
    harness.setClaudeSwap(
      JSON.stringify({
        schemaVersion: 1,
        activeAccountNumber: 1,
        accounts: [
          {
            number: 1,
            usageStatus: "relogin_required",
            lastGoodUsage: { fiveHour: { pct: 99 } },
            lastGoodFetchedAt: "2026-08-18T18:00:00Z",
          },
        ],
      }),
    );
    current = "2026-08-19T18:02:00.000Z";
    await collector.pollNow();
    let claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.claude;
    expect(claude?.accounts).toHaveLength(2);
    expect(claude?.accounts[0]).toMatchObject({
      active: true,
      issue: "auth_required",
      fetchedAt: before?.accounts[0]?.fetchedAt,
      percentRemaining: 70,
    });
    expect(claude?.accounts[1]).toMatchObject({ active: false, issue: "unavailable" });
    expect(claude?.fetchedAt).toBe(current);
    harness.failClaudeSwap();
    current = "2026-08-19T18:04:00.000Z";
    await collector.pollNow();
    claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.claude;
    expect(claude?.accounts[0]?.issue).toBe("auth_required");
    expect(claude?.fetchedAt).toBe("2026-08-19T18:02:00.000Z");
    expect(harness.diagnostics.filter((d) => d.code === "quota_accounts_failed")).toHaveLength(1);
    harness.healClaudeSwap();
    harness.setClaudeSwap(healthyClaudeSwap());
    await collector.pollNow();
    claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.claude;
    expect(claude?.accounts).toEqual(before?.accounts);
    expect(harness.calls.some((call) => call[2] === "claude")).toBe(false);
  });

  test("timed-out successful Codex output cannot introduce account identities", async () => {
    const harness = makeHarness();
    harness.respondRaw("codex", { exitCode: 0, stdout: fixture("codexbar-accounts.json"), timedOut: true });
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    expect(parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex?.accounts).toEqual([]);
    const source = JSON.parse(fixture("codexbar-accounts.json"))[0];
    source.account = "synthetic-new";
    harness.respondRaw("codex", { exitCode: 0, stdout: JSON.stringify([source]) });
    await collector.pollNow();
    expect(parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.codex?.accounts[0]?.label).toBe(
      "1",
    );
  });

  test("a cold malformed Claude inventory without an ambient source logs only its first transition", async () => {
    const harness = makeHarness(
      { binaryPresent: false, claudeSwapBinaryPresent: false },
      {
        claudeSwapExec: async () => ({ exitCode: 0, stdout: "private malformed inventory" }),
      },
    );
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    await collector.pollNow();
    expect(harness.diagnostics.filter((d) => d.code === "quota_accounts_failed")).toHaveLength(1);
  });

  test("initial Claude account errors log once while cached source timestamps remain unchanged", async () => {
    let current = NOW;
    const harness = makeHarness({}, { now: () => current });
    harness.setClaudeSwap(fixture("claude-swap-accounts.json"));
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    const before = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.claude;
    current = "2026-08-19T18:02:00.000Z";
    await collector.pollNow();
    const after = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "null")).providers.claude;
    expect(after?.accounts).toEqual(before?.accounts);
    expect(after?.fetchedAt).toBe(current);
    expect(harness.diagnostics.filter((d) => d.code === "quota_accounts_failed")).toHaveLength(1);
  });

  test("the atomic file writer publishes valid v3 accounts to the temporary output path", async () => {
    const harness = makeHarness();
    delete harness.deps.writeFile;
    harness.respondRaw("codex", { exitCode: 0, stdout: fixture("codexbar-accounts.json") });
    await createQuotaCollector(harness.deps).pollNow();
    expect(parseQuotaSnapshot(JSON.parse(readFileSync(quotaPath, "utf8"))).providers.codex?.accounts).toHaveLength(2);
  });

  test("publishes all six providers in contract order after successful runs", async () => {
    const harness = makeHarness();
    await createQuotaCollector(harness.deps).pollNow();
    const writes = harness.writes();
    expect(writes.length).toBe(1);
    const snapshot = parseQuotaSnapshot(JSON.parse(writes[0] ?? ""));
    expect(Object.keys(snapshot.providers)).toEqual([...ALL_PROVIDERS]);
    expect(snapshot.providers["claude"]).toMatchObject({
      percentRemaining: null,
      weeklyPercentRemaining: null,
      unavailable: false,
      fetchedAt: NOW,
    });
    expect(snapshot.providers["claude"]?.history).toEqual([]);
    expect(snapshot.providers["codex"]).toMatchObject({ percentRemaining: 70, weeklyPercentRemaining: 80 });
    expect(snapshot.providers["kimi"]).toMatchObject({ percentRemaining: 60, weeklyPercentRemaining: 70 });
    expect(snapshot.providers["zai"]?.percentRemaining).toBe(87.5);
    expect(snapshot.providers["zai"]?.weeklyPercentRemaining).toBe(62.5);
    expect(snapshot.providers["qwen"]).toMatchObject({ percentRemaining: 75, weeklyPercentRemaining: 50 });
    expect(snapshot.providers["agy"]).toMatchObject({
      percentRemaining: null,
      weeklyPercentRemaining: null,
      unavailable: false,
      fetchedAt: NOW,
    });
    expect(snapshot.providers["agy"]?.extraWindows.map((w) => w.label)).toEqual([
      "Gemini 5h",
      "Gemini wk",
      "Claude/GPT 5h",
      "Claude/GPT wk",
    ]);
    // Grouped claude is served by the cswap read — no codexbar claude probe.
    expect(harness.calls).toEqual(
      (["codex", "kimi", "qwen", "agy", "zai"] as const).map((provider) => [
        "usage",
        "--provider",
        CODEXBAR_PROVIDER_ARGS[provider],
        "--format",
        "json",
        "--log-level",
        "critical",
        ...(provider === "codex" ? ["--all-accounts"] : []),
      ]),
    );
    expect(harness.claudeSwapCalls).toEqual([["list", "--json"]]);
    expect(harness.claudeSwapTimeouts).toEqual([5_000]);
    expect(harness.timeouts).toEqual([90_000, 90_000, 90_000, 90_000, 90_000]);
    expect(QUOTA_EXEC_TIMEOUT_MS).toBe(90_000);
    expect(QUOTA_POLL_INTERVAL_MS).toBe(120_000);
    expect(snapshot.providers["claude"]?.accounts.map((account) => account.id)).toEqual([
      "claude-swap:1",
      "claude-swap:2",
    ]);
    expect(writes.join("\n")).not.toContain("@example.invalid");
    expect(writes.join("\n")).not.toContain("Ignored Corp");
  });

  test("publishes claude-swap accounts without touching the codexbar claude probe", async () => {
    const harness = makeHarness();
    await createQuotaCollector(harness.deps).pollNow();
    const snapshot = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? ""));
    expect(harness.calls.length).toBe(5);
    expect(harness.calls.some((call) => call[2] === "claude")).toBe(false);
    expect(harness.claudeSwapCalls).toEqual([["list", "--json"]]);
    expect(harness.claudeSwapTimeouts).toEqual([5_000]);
    expect(snapshot.providers["claude"]?.accounts.map((account) => account.id)).toEqual([
      "claude-swap:1",
      "claude-swap:2",
    ]);
  });

  test("a grouped claude entry ignores the ambient probe; a failed cswap read still dims the rows", async () => {
    const harness = makeHarness();
    const collector = createQuotaCollector(harness.deps);
    harness.fail("claude"); // the grouped pass never runs this probe
    await collector.pollNow();
    let claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(claude?.unavailable).toBe(false);
    expect(claude?.fetchedAt).toBe(NOW);
    expect(claude?.accounts.length).toBe(2);

    harness.heal("claude");
    harness.failClaudeSwap();
    await collector.pollNow();
    claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(claude?.unavailable).toBe(false);
    expect(claude?.accounts.every((account) => account.unavailable)).toBe(true);
  });

  test("synthesizes ambient Claude only when fewer than two accounts exist and CodexBar omits Claude", async () => {
    const harness = makeHarness();
    harness.omit("claude");
    harness.setClaudeSwap(
      JSON.stringify({
        schemaVersion: 1,
        activeAccountNumber: 1,
        accounts: [{ number: 1, usageStatus: "token_expired" }],
      }),
    );
    await createQuotaCollector(harness.deps).pollNow();
    const claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(claude).toMatchObject({ percentRemaining: null, unavailable: true });
    expect(claude?.accounts).toHaveLength(1);
  });

  test("missing claude-swap is a supported absence while ambient Claude remains", async () => {
    const harness = makeHarness({ claudeSwapBinaryPresent: false });
    await createQuotaCollector(harness.deps).pollNow();
    const claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(claude).toMatchObject({ percentRemaining: 80, unavailable: false, accounts: [] });
    expect(harness.diagnostics.filter((record) => record.code === "quota_accounts_failed")).toEqual([]);
  });

  test("preserves last-good accounts and logs only healthy-to-failed transitions", async () => {
    const harness = makeHarness();
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    harness.failClaudeSwap();
    await collector.pollNow();
    await collector.pollNow();
    const claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(claude?.accounts).toHaveLength(2);
    expect(claude?.accounts.every((account) => account.unavailable)).toBe(true);
    expect(harness.diagnostics.filter((record) => record.code === "quota_accounts_failed")).toHaveLength(1);

    harness.healClaudeSwap();
    await collector.pollNow();
    harness.failClaudeSwap();
    await collector.pollNow();
    expect(harness.diagnostics.filter((record) => record.code === "quota_accounts_failed")).toHaveLength(2);
    expect(JSON.stringify(harness.diagnostics)).not.toContain("private failure text");
  });

  test("successful zero and one account results authoritatively disable grouping", async () => {
    const harness = makeHarness();
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    harness.setClaudeSwap(JSON.stringify({ schemaVersion: 1, activeAccountNumber: 1, accounts: [] }));
    await collector.pollNow();
    expect(parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"]?.accounts).toEqual([]);

    harness.setClaudeSwap(
      JSON.stringify({
        schemaVersion: 1,
        activeAccountNumber: 1,
        accounts: [{ number: 1, usageStatus: "token_expired" }],
      }),
    );
    await collector.pollNow();
    expect(parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"]?.accounts).toHaveLength(1);
  });

  test("seeds last-good accounts across daemon restart", async () => {
    const seededAccounts = parseClaudeSwapAccounts(fixture("claude-swap-accounts.json"));
    if (seededAccounts.kind !== "ok") throw new Error("fixture must parse");
    const seeded = parseQuotaSnapshot({
      schemaVersion: 3,
      providers: {
        claude: {
          percentRemaining: 98,
          resetAt: null,
          weeklyPercentRemaining: 37,
          weeklyResetAt: null,
          unavailable: false,
          fetchedAt: NOW,
          history: [],
          extraWindows: [],
          accounts: seededAccounts.accounts,
        },
      },
    });
    const harness = makeHarness(
      { files: { [quotaPath]: JSON.stringify(seeded) } },
      { claudeSwapExec: () => Promise.resolve({ exitCode: 1, stdout: "private failure text" }) },
    );
    await createQuotaCollector(harness.deps).pollNow();
    const latest = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? ""));
    expect(latest.providers["claude"]?.accounts).toEqual(
      seededAccounts.accounts.map((account) => ({ ...account, issue: "unavailable", unavailable: true })),
    );
  });

  test("a grouped seed whose first new read fails starves with the seeded stamp", async () => {
    const seedStamp = "2026-08-19T17:50:00.000Z";
    const seededAccounts = parseClaudeSwapAccounts(fixture("claude-swap-accounts.json"));
    if (seededAccounts.kind !== "ok") throw new Error("fixture must parse");
    const seeded = parseQuotaSnapshot({
      schemaVersion: 3,
      providers: {
        claude: {
          percentRemaining: 62.5,
          resetAt: "2026-08-19T22:00:00.000Z",
          weeklyPercentRemaining: 88,
          weeklyResetAt: "2026-08-24T00:00:00.000Z",
          unavailable: false,
          fetchedAt: seedStamp,
          history: [],
          extraWindows: [],
          accounts: seededAccounts.accounts,
        },
      },
    });
    const harness = makeHarness(
      { files: { [quotaPath]: JSON.stringify(seeded) } },
      { claudeSwapExec: () => Promise.resolve({ exitCode: 1, stdout: "private failure text" }) },
    );
    await createQuotaCollector(harness.deps).pollNow();
    const claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(claude?.fetchedAt).toBe(seedStamp);
    expect(claude?.percentRemaining).toBeNull();
    expect(claude?.unavailable).toBe(false);
    expect(claude?.accounts).toEqual(
      seededAccounts.accounts.map((account) => ({ ...account, issue: "unavailable", unavailable: true })),
    );
    expect(harness.calls.some((call) => call[2] === "claude")).toBe(false);
    expect(harness.diagnostics.filter((record) => record.code === "quota_accounts_failed")).toHaveLength(0);
  });

  test("an unavailable v3 seed starves with unavailable canonicalized false", async () => {
    // Seed exactly as in the previous test, but with unavailable: true.
    const seedStamp = "2026-08-19T17:50:00.000Z";
    const seededAccounts = parseClaudeSwapAccounts(fixture("claude-swap-accounts.json"));
    if (seededAccounts.kind !== "ok") throw new Error("fixture must parse");
    const seeded = parseQuotaSnapshot({
      schemaVersion: 3,
      providers: {
        claude: {
          percentRemaining: 62.5,
          resetAt: "2026-08-19T22:00:00.000Z",
          weeklyPercentRemaining: 88,
          weeklyResetAt: "2026-08-24T00:00:00.000Z",
          unavailable: true,
          fetchedAt: seedStamp,
          history: [],
          extraWindows: [],
          accounts: seededAccounts.accounts,
        },
      },
    });
    const harness = makeHarness(
      { files: { [quotaPath]: JSON.stringify(seeded) } },
      { claudeSwapExec: () => Promise.resolve({ exitCode: 1, stdout: "private failure text" }) },
    );
    await createQuotaCollector(harness.deps).pollNow();
    const claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(claude?.fetchedAt).toBe(seedStamp);
    expect(claude?.unavailable).toBe(false); // canonicalized — group health rides the stamp's age
    expect(claude?.accounts.every((account) => account.unavailable)).toBe(true);
    expect(harness.calls.some((call) => call[2] === "claude")).toBe(false);
  });

  test("a v3 group without a usable stamp remains grouped without an ambient probe", async () => {
    // Seed ≥2 accounts under an emptyQuota()-shaped claude entry: fetchedAt
    // null, unavailable true, null windows.
    const seededAccounts = parseClaudeSwapAccounts(fixture("claude-swap-accounts.json"));
    if (seededAccounts.kind !== "ok") throw new Error("fixture must parse");
    const seeded = parseQuotaSnapshot({
      schemaVersion: 3,
      providers: {
        claude: {
          percentRemaining: null,
          resetAt: null,
          weeklyPercentRemaining: null,
          weeklyResetAt: null,
          unavailable: true,
          fetchedAt: null,
          history: [],
          extraWindows: [],
          accounts: seededAccounts.accounts,
        },
      },
    });
    const harness = makeHarness({ files: { [quotaPath]: JSON.stringify(seeded) } });
    harness.failClaudeSwap();
    await createQuotaCollector(harness.deps).pollNow();
    const claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(harness.calls.some((call) => call[2] === "claude")).toBe(false);
    expect(claude?.percentRemaining).toBeNull();
    expect(claude?.fetchedAt).toBeNull();
    expect(claude?.accounts.every((account) => account.unavailable)).toBe(true);
  });

  test("a failed cswap read keeps the group and starves the stamp — no probe, no widget rescue", async () => {
    // A fresh claude widget entry proves the rescue is not consulted — if it
    // were, percentRemaining would be 90 instead of null.
    const widget = JSON.stringify({
      generatedAt: NOW,
      entries: [
        {
          provider: "claude",
          primary: { windowMinutes: 300, usedPercent: 10, resetsAt: null },
          secondary: null,
          tertiary: null,
        },
      ],
    });
    let current = NOW;
    const harness = makeHarness({ files: { [widgetPath(tempDir)]: widget } }, { now: () => current });
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    const callsAfterFirstPass = harness.calls.length;

    current = "2026-08-19T18:02:00.000Z";
    harness.failClaudeSwap();
    harness.fail("claude"); // pre-change this sends the pass into the widget rescue
    await collector.pollNow();
    const claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(claude).toMatchObject({ percentRemaining: null, unavailable: false, fetchedAt: NOW });
    expect(claude?.accounts.every((account) => account.unavailable)).toBe(true);
    expect(harness.calls.length).toBe(callsAfterFirstPass + 5); // codex, kimi, zai, qwen, agy only
    expect(harness.diagnostics.filter((record) => record.code === "quota_failed")).toEqual([]);
    expect(harness.diagnostics.filter((record) => record.code === "quota_accounts_failed")).toHaveLength(1);

    current = "2026-08-19T18:04:00.000Z";
    harness.healClaudeSwap();
    harness.setClaudeSwap(fixture("claude-swap-accounts.json"));
    harness.heal("claude");
    await collector.pollNow();
    const healed = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    const expected = parseClaudeSwapAccounts(fixture("claude-swap-accounts.json"));
    if (expected.kind !== "ok") throw new Error("fixture must parse");
    expect(healed?.unavailable).toBe(false);
    expect(healed?.fetchedAt).toBe("2026-08-19T18:04:00.000Z");
    // The blanket command-failure marking clears: the rows return exactly to
    // the parser's per-seat health — seat 2's own usageStatus "unavailable"
    // in the fixture stays unavailable, seat 1 becomes available again.
    expect(healed?.accounts).toEqual(expected.accounts);
  });

  test("account subprocess errors stay payload-free in diagnostics", async () => {
    const harness = makeHarness(
      {},
      {
        claudeSwapExec: async () => {
          throw new Error("private caught failure text");
        },
      },
    );
    await createQuotaCollector(harness.deps).pollNow();
    expect(harness.diagnostics.filter((record) => record.code === "quota_accounts_failed")).toHaveLength(1);
    expect(JSON.stringify(harness.diagnostics)).not.toContain("private caught failure text");
  });

  test("a failed run keeps last-good data, marks unavailable, and logs only the transition", async () => {
    const harness = makeHarness();
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    harness.fail("codex", "zai");
    await collector.pollNow();
    await collector.pollNow();
    const snapshot = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? ""));
    expect(snapshot.providers["codex"]).toMatchObject({
      percentRemaining: 70,
      unavailable: true,
      fetchedAt: "2030-01-01T00:00:00.000Z",
    });
    expect(snapshot.providers["codex"]?.history.length).toBe(1);
    expect(snapshot.providers["kimi"]?.unavailable).toBe(false);
    const failures = harness.diagnostics.filter(
      (record) => record.code === "quota_failed" || record.code === "quota_accounts_failed",
    );
    expect(failures.map((record) => record.provider).sort()).toEqual(["codex", "zai"]);
    expect(failures.every((record) => record.component === "quota")).toBe(true);
  });

  test("a cold-start failure emits fixed diagnostics once per provider and again after recovery", async () => {
    const harness = makeHarness();
    const collector = createQuotaCollector(harness.deps);
    const failures = () =>
      harness.diagnostics.filter((record) => record.code === "quota_failed" || record.code === "quota_accounts_failed");
    // Grouped claude is served by cswap and never fails through the probe loop.
    const PROBING_PROVIDERS = ["codex", "kimi", "zai", "qwen", "agy"] as const;
    harness.fail(...PROBING_PROVIDERS);
    await collector.pollNow(); // first pass from cold start
    await collector.pollNow(); // repeated failure — no new records
    expect(failures().length).toBe(5);
    expect(new Set(failures().map((record) => record.provider))).toEqual(new Set(PROBING_PROVIDERS));
    expect(failures().every((record) => record.provider !== "claude")).toBe(true);
    harness.heal(...PROBING_PROVIDERS);
    await collector.pollNow(); // recovery emits nothing
    expect(failures().length).toBe(5);
    harness.fail(...PROBING_PROVIDERS);
    await collector.pollNow(); // recovery → failure is a new transition
    expect(failures().length).toBe(10);
  });

  test("a nonzero exit and unparseable stdout degrade to unavailable without escaping pollNow", async () => {
    const harness = makeHarness();
    const collector = createQuotaCollector(harness.deps);
    harness.fail(...ALL_PROVIDERS);
    await collector.pollNow();
    const first = parseQuotaSnapshot(JSON.parse(harness.writes()[0] ?? ""));
    expect(first.providers["kimi"]?.unavailable).toBe(true);
    expect(first.providers["kimi"]?.percentRemaining).toBeNull();
    harness.heal(...ALL_PROVIDERS);
    harness.respondRaw("kimi", { exitCode: 0, stdout: "garbage" });
    await collector.pollNow();
    const second = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? ""));
    expect(second.providers["kimi"]?.unavailable).toBe(true);
    expect(second.providers["codex"]?.unavailable).toBe(false);
  });

  test("a missing binary omits every provider without spawning", async () => {
    const harness = makeHarness({ binaryPresent: false, claudeSwapBinaryPresent: false });
    await createQuotaCollector(harness.deps).pollNow();
    expect(harness.calls.length).toBe(0);
    expect(harness.claudeSwapCalls.length).toBe(0);
    expect(parseQuotaSnapshot(JSON.parse(harness.writes()[0] ?? "")).providers).toEqual({});
  });

  test("a provider disabled in CodexBar (empty array) is omitted while the rest publish", async () => {
    const harness = makeHarness();
    harness.omit("kimi");
    await createQuotaCollector(harness.deps).pollNow();
    const snapshot = parseQuotaSnapshot(JSON.parse(harness.writes()[0] ?? ""));
    expect(Object.keys(snapshot.providers)).toEqual(["claude", "codex", "qwen", "agy", "zai"]);
  });

  test("the widget snapshot rescues a provider whose CLI probe fails", async () => {
    const harness = makeHarness({
      files: { [widgetPath(tempDir)]: widgetSnapshot("2026-08-19T17:50:00.000Z") },
    });
    harness.fail("qwen");
    await createQuotaCollector(harness.deps).pollNow();
    const snapshot = parseQuotaSnapshot(JSON.parse(harness.writes()[0] ?? ""));
    expect(snapshot.providers["qwen"]).toMatchObject({
      percentRemaining: null,
      weeklyPercentRemaining: 45,
      weeklyResetAt: "2026-08-27T21:36:00.000Z",
      unavailable: false,
    });
    expect(harness.diagnostics.filter((record) => record.code === "quota_failed")).toEqual([]);
  });

  test("the widget snapshot also rescues a provider the CLI reports absent", async () => {
    const harness = makeHarness({
      files: { [widgetPath(tempDir)]: widgetSnapshot("2026-08-19T17:50:00.000Z") },
    });
    harness.omit("qwen");
    await createQuotaCollector(harness.deps).pollNow();
    const snapshot = parseQuotaSnapshot(JSON.parse(harness.writes()[0] ?? ""));
    expect(snapshot.providers["qwen"]?.weeklyPercentRemaining).toBe(45);
  });

  test("a stale widget snapshot does not rescue a failed probe", async () => {
    const harness = makeHarness({
      files: { [widgetPath(tempDir)]: widgetSnapshot("2026-08-19T16:00:00.000Z") },
    });
    harness.fail("qwen");
    await createQuotaCollector(harness.deps).pollNow();
    const snapshot = parseQuotaSnapshot(JSON.parse(harness.writes()[0] ?? ""));
    expect(snapshot.providers["qwen"]).toMatchObject({ unavailable: true });
  });

  test("a successful CLI probe wins over the widget snapshot", async () => {
    const harness = makeHarness({
      files: { [widgetPath(tempDir)]: widgetSnapshot("2026-08-19T17:50:00.000Z") },
    });
    await createQuotaCollector(harness.deps).pollNow();
    const snapshot = parseQuotaSnapshot(JSON.parse(harness.writes()[0] ?? ""));
    // The qwen fixture carries session 75 / weekly 50; the widget says weekly 45.
    expect(snapshot.providers["qwen"]).toMatchObject({ percentRemaining: 75, weeklyPercentRemaining: 50 });
  });
  test("a hung widget read times out: the pass completes, probes run, one diagnostic", async () => {
    const harness = makeHarness(
      {},
      {
        widgetReadTimeoutMs: 10,
        readFile: (path: string) =>
          path.endsWith("widget-snapshot.json") ? new Promise<string | null>(() => {}) : Promise.resolve(null),
      },
    );
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    expect(harness.calls.length).toBeGreaterThan(0); // CLI probes still ran
    expect(harness.diagnostics).toContainEqual({
      timestamp: NOW,
      component: "quota",
      code: "widget_read_timeout",
    });
    // The reentrancy guard was released: a second pass runs and probes again.
    const probesAfterFirst = harness.calls.length;
    await collector.pollNow();
    expect(harness.calls.length).toBeGreaterThan(probesAfterFirst);
  });

  test("a stuck read is never doubled, and its late value is discarded — a fresh read rescues", async () => {
    let resolveWidget: ((value: string | null) => void) | null = null;
    let widgetReads = 0;
    let settleImmediately = false;
    const harness = makeHarness(
      {},
      {
        widgetReadTimeoutMs: 10,
        readFile: (path: string) => {
          if (!path.endsWith("widget-snapshot.json")) {
            return Promise.resolve(null);
          }
          widgetReads += 1;
          if (settleImmediately) {
            return Promise.resolve(widgetSnapshot("2026-08-19T17:50:00.000Z"));
          }
          return new Promise<string | null>((resolve) => {
            resolveWidget = resolve;
          });
        },
      },
    );
    harness.fail("qwen"); // only the widget could rescue qwen
    const collector = createQuotaCollector(harness.deps);

    await collector.pollNow(); // times out; qwen stays failed
    expect(widgetReads).toBe(1);
    let snapshot = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? ""));
    expect(snapshot.providers["qwen"]).toMatchObject({ unavailable: true });

    await collector.pollNow(); // still stuck: no second read, no second diagnostic
    expect(widgetReads).toBe(1);
    expect(harness.diagnostics.filter((record) => record.code === "widget_read_timeout")).toHaveLength(1);

    // The abandoned read finally lands — its value must go nowhere.
    (resolveWidget as unknown as (value: string | null) => void)?.(widgetSnapshot("2026-08-19T17:50:00.000Z"));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    settleImmediately = true;
    await collector.pollNow(); // a NEW read starts and rescues qwen
    expect(widgetReads).toBe(2);
    snapshot = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? ""));
    expect(snapshot.providers["qwen"]).toMatchObject({
      weeklyPercentRemaining: 45,
      unavailable: false,
    });
  });

  test("a stuck widget read yields the event loop while the race runs", async () => {
    const harness = makeHarness(
      {},
      {
        widgetReadTimeoutMs: 20,
        readFile: (path: string) =>
          path.endsWith("widget-snapshot.json") ? new Promise<string | null>(() => {}) : Promise.resolve(null),
      },
    );
    const collector = createQuotaCollector(harness.deps);
    const pass = collector.pollNow();
    let ticked = false;
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        ticked = true;
        resolve();
      }, 0),
    );
    expect(ticked).toBe(true); // the loop was free mid-pass
    await pass;
  });
  test("a weekly-only reading publishes null session fields and appends no history", async () => {
    const harness = makeHarness();
    harness.respondRaw("codex", {
      exitCode: 0,
      stdout: JSON.stringify([
        {
          usage: {
            updatedAt: NOW,
            primary: null,
            secondary: { windowMinutes: 10080, usedPercent: 25, resetsAt: "2026-08-27T06:03:05Z" },
            tertiary: null,
          },
          provider: "codex",
        },
      ]),
    });
    await createQuotaCollector(harness.deps).pollNow();
    const snapshot = parseQuotaSnapshot(JSON.parse(harness.writes()[0] ?? ""));
    expect(snapshot.providers["codex"]).toMatchObject({
      percentRemaining: null,
      resetAt: null,
      weeklyPercentRemaining: 75,
      weeklyResetAt: "2026-08-27T06:03:05.000Z",
      unavailable: false,
      fetchedAt: NOW,
    });
    expect(snapshot.providers["codex"]?.history).toEqual([]);
  });

  test("concurrent pollNow calls collapse into one pass", async () => {
    const harness = makeHarness();
    const collector = createQuotaCollector(harness.deps);
    await Promise.all([collector.pollNow(), collector.pollNow()]);
    expect(harness.calls.length).toBe(5);
    expect(harness.claudeSwapCalls).toEqual([["list", "--json"]]);
  });

  test("start is idempotent, stop disarms the one interval, and start-after-stop works", () => {
    const armed: number[] = [];
    const disarmed: number[] = [];
    let nextHandle = 0;
    const harness = makeHarness(
      {},
      {
        schedule: (_tick, intervalMs) => {
          const handle = ++nextHandle;
          armed.push(handle);
          expect(intervalMs).toBe(QUOTA_POLL_INTERVAL_MS);
          return () => {
            disarmed.push(handle);
          };
        },
      },
    );
    const collector = createQuotaCollector(harness.deps);
    collector.start();
    collector.start(); // idempotent — no second interval
    expect(armed.length).toBe(1);
    expect(disarmed.length).toBe(0);
    collector.stop();
    expect(disarmed).toEqual([1]);
    collector.start(); // re-arms after stop
    expect(armed.length).toBe(2);
    collector.stop();
    expect(disarmed).toEqual([1, 2]);
  });

  test("a throwing dependency mid-pass is contained: pollNow resolves, nothing publishes, the next pass recovers", async () => {
    let clockBroken = false;
    const harness = makeHarness(
      {},
      {
        now: () => {
          if (clockBroken) {
            throw new Error("clock exploded");
          }
          return NOW;
        },
      },
    );
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    expect(harness.writes().length).toBe(1);
    clockBroken = true;
    await collector.pollNow(); // resolves instead of rejecting
    expect(harness.writes().length).toBe(1); // the aborted pass publishes nothing
    clockBroken = false;
    await collector.pollNow();
    expect(harness.writes().length).toBe(2);
  });

  test("writes happen only when the snapshot changes", async () => {
    const harness = makeHarness();
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    await collector.pollNow(); // history appends each success, so this differs
    expect(harness.writes().length).toBe(2);
    harness.fail(...ALL_PROVIDERS);
    await collector.pollNow(); // unavailable flips — a real change
    const afterFailure = harness.writes().length;
    await collector.pollNow(); // converged failure state — nothing new to write
    expect(harness.writes().length).toBe(afterFailure);
  });

  test("seeding from an existing file preserves last-good data across a restart", async () => {
    const seeded = JSON.stringify({
      schemaVersion: 3,
      providers: {
        claude: {
          percentRemaining: 62.5,
          resetAt: "2026-08-19T22:00:00.000Z",
          weeklyPercentRemaining: 88,
          weeklyResetAt: "2026-08-24T00:00:00.000Z",
          unavailable: false,
          fetchedAt: "2026-08-19T17:00:00.000Z",
          history: [{ fetchedAt: "2026-08-19T17:00:00.000Z", fractionRemaining: 0.625 }],
          extraWindows: [],
          accounts: [],
        },
      },
    });
    const harness = makeHarness({
      binaryPresent: true,
      claudeSwapBinaryPresent: false,
      files: { [quotaPath]: seeded },
    });
    harness.fail(...ALL_PROVIDERS);
    await createQuotaCollector(harness.deps).pollNow();
    const snapshot = parseQuotaSnapshot(JSON.parse(harness.writes()[0] ?? ""));
    expect(snapshot.providers["claude"]).toMatchObject({ percentRemaining: 62.5, unavailable: true });
  });

  test.each([1, 2])("quota schema v%i cannot seed retained state", async (schemaVersion) => {
    const oldSnapshot = JSON.stringify({
      schemaVersion,
      providers: {
        claude: {
          percentRemaining: 62.5,
          resetAt: "2026-08-19T22:00:00.000Z",
          weeklyPercentRemaining: 88,
          weeklyResetAt: "2026-08-24T00:00:00.000Z",
          unavailable: false,
          fetchedAt: "2026-08-19T17:00:00.000Z",
          history: [{ fetchedAt: "2026-08-19T17:00:00.000Z", fractionRemaining: 0.625 }],
          extraWindows: [],
          accounts: [],
        },
      },
    });
    const harness = makeHarness({
      files: { [quotaPath]: oldSnapshot },
      claudeSwapBinaryPresent: false,
    });
    harness.fail("claude");
    await createQuotaCollector(harness.deps).pollNow();
    const snapshot = parseQuotaSnapshot(JSON.parse(harness.writes()[0] ?? ""));
    expect(snapshot.providers["claude"]).toMatchObject({
      percentRemaining: null,
      fetchedAt: null,
      unavailable: true,
    });
  });

  test("the binary candidates prefer the homebrew symlink, then fall back", () => {
    expect(CODEXBAR_BINARY_CANDIDATES).toEqual([
      "/opt/homebrew/bin/codexbar",
      "/usr/local/bin/codexbar",
      "/Applications/CodexBar.app/Contents/Helpers/CodexBarCLI",
    ]);
  });

  test("extra rate windows publish with provider-stripped labels; selected windows stay out", async () => {
    const harness = makeHarness();
    await createQuotaCollector(harness.deps).pollNow();
    const snapshot = parseQuotaSnapshot(JSON.parse(harness.writes()[0] ?? ""));
    // Grouped claude is served by the cswap read; its ambient windows don't publish.
    expect(snapshot.providers["claude"]?.extraWindows).toEqual([]);
    // Codex's Spark 5-hour is selected as its session window; only Spark Weekly publishes.
    expect(snapshot.providers["codex"]?.extraWindows).toEqual([
      { id: "codex-spark-weekly", label: "Spark Weekly", percentRemaining: 60, resetAt: "2030-01-15T00:00:00.000Z" },
    ]);
    expect(snapshot.providers["kimi"]?.extraWindows).toEqual([]);
  });

  test("the widget snapshot rescue publishes no extra windows", async () => {
    const harness = makeHarness({
      files: { [widgetPath(tempDir)]: widgetSnapshot("2026-08-19T17:50:00.000Z") },
    });
    harness.fail("qwen");
    await createQuotaCollector(harness.deps).pollNow();
    const snapshot = parseQuotaSnapshot(JSON.parse(harness.writes()[0] ?? ""));
    expect(snapshot.providers["qwen"]?.extraWindows).toEqual([]);
  });

  test("extra labels cap at 14 code points and unnamed extras drop", async () => {
    const harness = makeHarness();
    harness.respondRaw("kimi", {
      exitCode: 0,
      stdout: JSON.stringify([
        {
          provider: "kimi",
          usage: {
            primary: { windowMinutes: 300, usedPercent: 16, resetsAt: "2026-08-19T19:00:00Z" },
            secondary: { windowMinutes: 10080, usedPercent: 12, resetsAt: "2026-08-26T18:00:00Z" },
            tertiary: null,
            extraRateWindows: [
              {
                id: "kimi-bonus",
                title: "Kimi Bonus Context Window",
                window: { windowMinutes: 1440, usedPercent: 50, resetsAt: "2026-08-20T18:00:00Z" },
              },
              { window: { windowMinutes: 1440, usedPercent: 10, resetsAt: null } },
            ],
          },
        },
      ]),
    });
    await createQuotaCollector(harness.deps).pollNow();
    const snapshot = parseQuotaSnapshot(JSON.parse(harness.writes()[0] ?? ""));
    expect(snapshot.providers["kimi"]?.extraWindows).toEqual([
      { id: "kimi-bonus", label: "Bonus Context…", percentRemaining: 50, resetAt: "2026-08-20T18:00:00.000Z" },
    ]);
  });

  test("an extra label whose cut lands mid-word is 14 code points including the ellipsis", async () => {
    const harness = makeHarness();
    harness.respondRaw("kimi", {
      exitCode: 0,
      stdout: JSON.stringify([
        {
          provider: "kimi",
          usage: {
            primary: { windowMinutes: 300, usedPercent: 16, resetsAt: "2026-08-19T19:00:00Z" },
            secondary: { windowMinutes: 10080, usedPercent: 12, resetsAt: "2026-08-26T18:00:00Z" },
            tertiary: null,
            extraRateWindows: [
              {
                id: "kimi-long",
                title: "Kimi LongBonusWindow",
                window: { windowMinutes: 1440, usedPercent: 50, resetsAt: "2026-08-20T18:00:00Z" },
              },
            ],
          },
        },
      ]),
    });
    await createQuotaCollector(harness.deps).pollNow();
    const snapshot = parseQuotaSnapshot(JSON.parse(harness.writes()[0] ?? ""));
    // "LongBonusWindow" has no whitespace at the 14th code point — the ellipsis must be the 14th.
    const label = snapshot.providers["kimi"]?.extraWindows[0]?.label ?? "";
    expect(label).toBe("LongBonusWind…");
    expect([...label].length).toBe(14);
  });

  test("a successful cswap read with two accounts serves the claude entry and skips the codexbar claude probe", async () => {
    // A fresh claude widget entry proves the rescue path is not consulted either —
    // if it were, percentRemaining would be 90 instead of null.
    const widgetWithClaude = JSON.stringify({
      generatedAt: NOW,
      entries: [
        {
          provider: "claude",
          primary: { windowMinutes: 300, usedPercent: 10, resetsAt: null },
          secondary: { windowMinutes: 10080, usedPercent: 20, resetsAt: null },
          tertiary: null,
        },
      ],
    });
    const harness = makeHarness({ files: { [widgetPath(tempDir)]: widgetWithClaude } });
    await createQuotaCollector(harness.deps).pollNow();
    const snapshot = parseQuotaSnapshot(JSON.parse(harness.writes()[0] ?? ""));
    const expected = parseClaudeSwapAccounts(healthyClaudeSwap());
    if (expected.kind !== "ok") throw new Error("fixture must parse");
    expect(snapshot.providers["claude"]).toEqual({
      percentRemaining: null,
      resetAt: null,
      weeklyPercentRemaining: null,
      weeklyResetAt: null,
      unavailable: false,
      fetchedAt: NOW,
      history: [],
      extraWindows: [],
      accounts: expected.accounts,
    });
    expect(harness.calls.some((call) => call[2] === "claude")).toBe(false);
    expect(harness.claudeSwapCalls).toEqual([["list", "--json"]]);
  });

  test("the cswap read precedes the provider probe loop", async () => {
    const sequence: string[] = [];
    const harness = makeHarness(
      {},
      {
        exec: (args) => {
          sequence.push(`codexbar:${args[2]}`);
          const name = FIXTURE_BY_PROVIDER[args[2] ?? ""];
          return Promise.resolve({ exitCode: 0, stdout: name === undefined ? "[]" : fixture(name) });
        },
        claudeSwapExec: () => {
          sequence.push("cswap");
          return Promise.resolve({ exitCode: 0, stdout: fixture("claude-swap-accounts.json") });
        },
      },
    );
    await createQuotaCollector(harness.deps).pollNow();
    expect(sequence[0]).toBe("cswap");
    expect(sequence.slice(1)).toEqual([
      "codexbar:codex",
      "codexbar:kimi",
      "codexbar:alibabatokenplan",
      "codexbar:antigravity",
      "codexbar:zai",
    ]);
  });

  test("buildQuotaExecPath prepends ~/.local/bin, ~/.bun/bin, /opt/homebrew/bin, and /usr/local/bin without duplicating entries", () => {
    expect(buildQuotaExecPath("/Users/test", "/usr/bin:/bin:/opt/homebrew/bin:/Users/test/.bun/bin")).toBe(
      "/Users/test/.local/bin:/Users/test/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    );
    expect(buildQuotaExecPath("/Users/test", "")).toBe(
      "/Users/test/.local/bin:/Users/test/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    );
  });

  test("buildQuotaExecPath resolves ~/.nvm default alias (including chained and prefix aliases) when installed", () => {
    const fakeHome = join(tempDir, "nvm-home");
    mkdirSync(join(fakeHome, ".nvm", "versions", "node", "v22.9.0", "bin"), { recursive: true });
    mkdirSync(join(fakeHome, ".nvm", "versions", "node", "v24.2.0", "bin"), { recursive: true });
    mkdirSync(join(fakeHome, ".nvm", "versions", "node", "v24.14.0", "bin"), { recursive: true });
    mkdirSync(join(fakeHome, ".nvm", "alias", "lts"), { recursive: true });
    writeFileSync(join(fakeHome, ".nvm", "alias", "default"), "v22.9.0\n");

    const v22Bin = join(fakeHome, ".nvm", "versions", "node", "v22.9.0", "bin");
    expect(buildQuotaExecPath(fakeHome, "/usr/bin:/bin")).toBe(
      `${join(fakeHome, ".local", "bin")}:${join(fakeHome, ".bun", "bin")}:${v22Bin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
    );

    // Chained alias: default -> lts/* -> lts/krypton -> v24.14.0
    writeFileSync(join(fakeHome, ".nvm", "alias", "default"), "lts/*\n");
    writeFileSync(join(fakeHome, ".nvm", "alias", "lts", "*"), "lts/krypton\n");
    writeFileSync(join(fakeHome, ".nvm", "alias", "lts", "krypton"), "v24.14.0\n");
    const v24LatestBin = join(fakeHome, ".nvm", "versions", "node", "v24.14.0", "bin");
    expect(buildQuotaExecPath(fakeHome, `/usr/bin:${v24LatestBin}:/bin`)).toBe(
      `${join(fakeHome, ".local", "bin")}:${join(fakeHome, ".bun", "bin")}:${v24LatestBin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
    );

    // Major-version prefix alias selects highest matching semver (v24.14.0 > v24.2.0)
    writeFileSync(join(fakeHome, ".nvm", "alias", "default"), "24\n");
    expect(buildQuotaExecPath(fakeHome, "/usr/bin:/bin")).toContain(`:${v24LatestBin}:`);
  });

  test("buildQuotaExecPath falls back to highest installed nvm semver when default alias is missing, broken, or cyclic", () => {
    const fakeHome = join(tempDir, "nvm-fallback-home");
    mkdirSync(join(fakeHome, ".nvm", "versions", "node", "v9.0.0", "bin"), { recursive: true });
    mkdirSync(join(fakeHome, ".nvm", "versions", "node", "v24.2.0", "bin"), { recursive: true });
    mkdirSync(join(fakeHome, ".nvm", "versions", "node", "v24.14.0", "bin"), { recursive: true });
    const v24LatestBin = join(fakeHome, ".nvm", "versions", "node", "v24.14.0", "bin");

    // No alias/default file
    expect(buildQuotaExecPath(fakeHome, "/usr/bin:/bin")).toContain(`:${v24LatestBin}:`);

    // Cyclic alias and path-traversal alias both fall back cleanly without throwing
    mkdirSync(join(fakeHome, ".nvm", "alias"), { recursive: true });
    writeFileSync(join(fakeHome, ".nvm", "alias", "default"), "loop\n");
    writeFileSync(join(fakeHome, ".nvm", "alias", "loop"), "default\n");
    expect(buildQuotaExecPath(fakeHome, "/usr/bin:/bin")).toContain(`:${v24LatestBin}:`);

    writeFileSync(join(fakeHome, ".nvm", "alias", "default"), "../outside\n");
    expect(buildQuotaExecPath(fakeHome, "/usr/bin:/bin")).toContain(`:${v24LatestBin}:`);
  });

  test("each successful cswap read restamps the grouped entry; the history ring does not grow", async () => {
    let current = NOW;
    const harness = makeHarness({}, { now: () => current });
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    let claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(claude?.fetchedAt).toBe(NOW);
    expect(claude?.history).toEqual([]);
    current = "2026-08-19T18:02:00.000Z";
    await collector.pollNow();
    claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(claude?.fetchedAt).toBe("2026-08-19T18:02:00.000Z");
    expect(claude?.history).toEqual([]);
  });

  test("grouped publication carries the prior claude history ring frozen", async () => {
    const seeded = JSON.stringify({
      schemaVersion: 3,
      providers: {
        claude: {
          percentRemaining: 62.5,
          resetAt: "2026-08-19T22:00:00.000Z",
          weeklyPercentRemaining: 88,
          weeklyResetAt: "2026-08-24T00:00:00.000Z",
          unavailable: false,
          fetchedAt: "2026-08-19T17:58:00.000Z",
          history: [{ fetchedAt: "2026-08-19T17:58:00.000Z", fractionRemaining: 0.625 }],
          extraWindows: [],
          accounts: [],
        },
      },
    });
    const harness = makeHarness({ files: { [quotaPath]: seeded } });
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow();
    let claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(claude?.history).toEqual([{ fetchedAt: "2026-08-19T17:58:00.000Z", fractionRemaining: 0.625 }]);
    await collector.pollNow();
    claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(claude?.history).toEqual([{ fetchedAt: "2026-08-19T17:58:00.000Z", fractionRemaining: 0.625 }]);
  });

  test("an aborted first grouped pass leaves nothing retained — a later cswap failure falls back", async () => {
    let nowCalls = 0;
    const harness = makeHarness(
      {},
      {
        now: () => {
          nowCalls += 1;
          // Pass 1: the widget parse (call 1) and the cswap stamp (call 2)
          // succeed; the probe loop's first stamp (codex) explodes and the
          // pass aborts before the grouped commit.
          if (nowCalls === 3 || nowCalls === 4) {
            throw new Error("clock exploded");
          }
          return NOW;
        },
      },
    );
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow(); // aborts after the cswap read, before any commit
    expect(harness.writes().length).toBe(0);

    harness.failClaudeSwap();
    await collector.pollNow();
    const claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(harness.calls.some((call) => call[2] === "claude")).toBe(true);
    expect(claude).toMatchObject({ percentRemaining: 80, unavailable: false });
    expect(claude?.accounts).toEqual([]);
  });

  test("an aborted de-grouping pass cannot desync retention from the published group", async () => {
    const harness = makeHarness();
    const collector = createQuotaCollector(harness.deps);
    await collector.pollNow(); // pass 1: grouped from the fixture's two accounts
    const grouped = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    harness.setClaudeSwap(
      JSON.stringify({
        schemaVersion: 1,
        activeAccountNumber: 1,
        accounts: [
          {
            number: 1,
            usageStatus: "ok",
            usageFetchedAt: "2026-08-19T17:00:00Z",
            usage: { fiveHour: { pct: 30 } },
          },
        ],
      }),
    );
    harness.throwOnce("kimi"); // pass 2 aborts inside the four-provider loop, before claude resolution
    await collector.pollNow(); // contained by pollNow's catch; nothing published, claude untouched
    const passThreeStart = harness.calls.length;
    harness.failClaudeSwap();
    await collector.pollNow(); // pass 3: failed read against still-consistent grouped state
    const claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(claude?.fetchedAt).toBe(grouped?.fetchedAt); // starvation, no restamp
    expect(claude?.accounts.map((account) => account.id)).toEqual(grouped?.accounts.map((account) => account.id));
    expect(claude?.accounts.every((account) => account.unavailable)).toBe(true);
    expect(harness.calls.slice(passThreeStart).some((call) => call[2] === "claude")).toBe(false);
  });

  test("below two accounts the claude entry stays byte-identical to today's codexbar shape", async () => {
    const harness = makeHarness();
    const collector = createQuotaCollector(harness.deps);

    harness.setClaudeSwap(JSON.stringify({ schemaVersion: 1, activeAccountNumber: 1, accounts: [] }));
    await collector.pollNow();
    let claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(harness.calls.filter((call) => call[2] === "claude")).toHaveLength(1);
    expect(claude).toEqual({
      percentRemaining: 80,
      resetAt: "2030-01-01T05:00:00.000Z",
      weeklyPercentRemaining: 40,
      weeklyResetAt: "2030-01-08T00:00:00.000Z",
      unavailable: false,
      fetchedAt: NOW,
      history: [{ fetchedAt: NOW, fractionRemaining: 0.8 }],
      extraWindows: [
        {
          id: "claude-weekly-scoped-fable",
          label: "Fable only",
          percentRemaining: 70,
          resetAt: "2030-01-15T00:00:00.000Z",
        },
      ],
      accounts: [],
    });

    harness.setClaudeSwap(
      JSON.stringify({
        schemaVersion: 1,
        activeAccountNumber: 1,
        accounts: [
          {
            number: 1,
            usageStatus: "ok",
            usageFetchedAt: "2026-08-19T17:00:00Z",
            usage: {
              fiveHour: { pct: 30, resetsAt: "2026-08-19T22:00:00Z" },
              sevenDay: { pct: 60, resetsAt: "2026-08-24T00:00:00Z" },
            },
          },
        ],
      }),
    );
    await collector.pollNow();
    claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(harness.calls.filter((call) => call[2] === "claude")).toHaveLength(2);
    expect(claude?.percentRemaining).toBe(80);
    expect(claude?.fetchedAt).toBe(NOW);
    expect(claude?.accounts).toEqual([
      {
        id: "claude-swap:1",
        label: "1",
        active: true,
        percentRemaining: 70,
        resetAt: "2026-08-19T22:00:00.000Z",
        weeklyPercentRemaining: 40,
        weeklyResetAt: "2026-08-24T00:00:00.000Z",
        issue: null,
        unavailable: false,
        fetchedAt: "2026-08-19T17:00:00.000Z",
        extraWindows: [],
      },
    ]);
  });

  test("a failed cswap read with fewer than two retained accounts falls back to the codexbar claude probe", async () => {
    const harness = makeHarness();
    const collector = createQuotaCollector(harness.deps);
    harness.failClaudeSwap();
    await collector.pollNow(); // cold start: nothing retained
    let claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(harness.calls.some((call) => call[2] === "claude")).toBe(true);
    expect(claude).toMatchObject({ percentRemaining: 80, unavailable: false });
    expect(claude?.accounts).toEqual([]);

    harness.healClaudeSwap();
    harness.setClaudeSwap(
      JSON.stringify({
        schemaVersion: 1,
        activeAccountNumber: 1,
        accounts: [
          {
            number: 1,
            usageStatus: "ok",
            usageFetchedAt: "2026-08-19T17:00:00Z",
            usage: { fiveHour: { pct: 30 } },
          },
        ],
      }),
    );
    await collector.pollNow(); // one account: fallback territory
    harness.failClaudeSwap();
    await collector.pollNow(); // failed with one retained account: still fallback
    claude = parseQuotaSnapshot(JSON.parse(harness.writes().at(-1) ?? "")).providers["claude"];
    expect(harness.calls.filter((call) => call[2] === "claude").length).toBe(3);
    expect(claude?.percentRemaining).toBe(80);
    expect(claude?.accounts).toHaveLength(1);
    expect(claude?.accounts[0]?.unavailable).toBe(true);
  });
});
