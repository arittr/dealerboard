import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QUOTA_PROVIDER_ICONS } from "../app/src/provider-marks";
import { type QuotaAccountMeterModel, type QuotaPanelModel, reduceQuotaRead } from "../app/src/quota";
import { QUOTA_DENSITY, QUOTA_DENSITY_PRESETS } from "../app/src/quota-density";
import { quotaDetailsModel } from "../app/src/quota-details";
import { quotaRenderModel, type RailModel, railRenderSignature, renderRail } from "../app/src/rail";
import type { HourlyActivityBucket, TokenUsageRailModel } from "../app/src/token-usage";
import { PREVIEW_NOW, quotaFixture } from "./fixtures/quota/preview-host";
import { effectiveDeclarations } from "./support/css";
import { descendants, hasClass, renderedText, withFakeDocument } from "./support/fake-dom";

const NOW = Date.parse("2026-08-25T20:00:00Z");

const quotaPanel = (overrides: Partial<QuotaPanelModel> = {}): QuotaPanelModel => ({
  provider: "claude",
  windows: [{ tag: "session", percentRemaining: 55, resetAtMs: NOW + 90_000 }],
  bindingIndex: 0,
  state: "ok",
  issue: null,
  fetchedAtMs: NOW - 60_000,
  history: [],
  accounts: [],
  ...overrides,
});

const quotaAccount = (overrides: Partial<QuotaAccountMeterModel> = {}): QuotaAccountMeterModel => ({
  id: "claude-swap:1",
  label: "1",
  active: false,
  windows: [{ tag: "session", percentRemaining: 55, resetAtMs: NOW + 90_000 }],
  bindingIndex: 0,
  state: "ok",
  issue: null,
  fetchedAtMs: NOW - 60_000,
  ...overrides,
});

const groupedClaude = (): QuotaPanelModel =>
  quotaPanel({
    accounts: [
      quotaAccount(),
      quotaAccount({
        id: "claude-swap:2",
        label: "2",
        active: true,
        state: "unavailable",
        issue: "unavailable",
        windows: [
          { tag: "session", percentRemaining: 20, resetAtMs: NOW + 90_000 },
          { tag: "weekly", percentRemaining: 70, resetAtMs: null },
        ],
      }),
    ],
  });

const model = (overrides: Partial<RailModel> = {}): RailModel => ({
  degraded: false,
  unreadCount: 3,
  quota: [quotaPanel()],
  quotaDensity: QUOTA_DENSITY,
  tokens: { state: "hidden" },
  now: new Date(NOW),
  ...overrides,
});

describe("railRenderSignature", () => {
  test("stable across ticks that change no rendered text, so the 1s cadence can skip", () => {
    // 20s later the reset countdown still rounds to the same minute label.
    expect(railRenderSignature(model())).toBe(railRenderSignature(model({ now: new Date(NOW + 20_000) })));
  });

  test("changes when a tick rolls the countdown to a new minute label", () => {
    expect(railRenderSignature(model())).not.toBe(railRenderSignature(model({ now: new Date(NOW + 45_000) })));
  });

  test("changes on unread count and degraded flips", () => {
    const base = railRenderSignature(model());
    expect(railRenderSignature(model({ unreadCount: 4 }))).not.toBe(base);
    expect(railRenderSignature(model({ degraded: true }))).not.toBe(base);
    expect(railRenderSignature(model({ quotaDensity: "compact" }))).not.toBe(base);
  });

  test("changes when a quota panel's binding percent moves", () => {
    const moved = quotaPanel({ windows: [{ tag: "session", percentRemaining: 54, resetAtMs: NOW + 90_000 }] });
    expect(railRenderSignature(model({ quota: [moved] }))).not.toBe(railRenderSignature(model()));
  });

  test("tracks only visible non-binding tick positions", () => {
    const windows = (weekly: number) => [
      { tag: "session", percentRemaining: 55, resetAtMs: NOW + 90_000 },
      { tag: "weekly", percentRemaining: weekly, resetAtMs: null },
    ];
    const before = model({ quota: [quotaPanel({ windows: windows(90) })] });
    const after = model({ quota: [quotaPanel({ windows: windows(89) })] });
    expect(railRenderSignature(after)).not.toBe(railRenderSignature(before));
    const tagAndResetOnly = model({
      quota: [
        quotaPanel({
          windows: [
            { tag: "session", percentRemaining: 55, resetAtMs: NOW + 90_000 },
            { tag: "monthly", percentRemaining: 90, resetAtMs: NOW + 10 * 60_000 },
          ],
        }),
      ],
    });
    expect(railRenderSignature(tagAndResetOnly)).toBe(railRenderSignature(before));
  });

  test("tracks account identity, active state, state, fill, ticks, and displayed countdown", () => {
    const base = groupedClaude();
    const first = base.accounts[0];
    const second = base.accounts[1];
    if (first === undefined || second === undefined) throw new Error("grouped fixture must contain two accounts");
    const changed = (account: QuotaAccountMeterModel): string =>
      railRenderSignature(model({ quota: [{ ...base, accounts: [first, account] }] }));
    const signature = railRenderSignature(model({ quota: [base] }));
    expect(changed({ ...second, id: "claude-swap:3", label: "3" })).not.toBe(signature);
    expect(changed({ ...second, active: false })).not.toBe(signature);
    expect(changed({ ...second, state: "ok" })).not.toBe(signature);
    expect(
      changed({ ...second, windows: [{ tag: "session", percentRemaining: 54, resetAtMs: NOW + 90_000 }] }),
    ).not.toBe(signature);
    expect(railRenderSignature(model({ quota: [base], now: new Date(NOW + 20_000) }))).not.toBe(signature);
  });

  test("ignores hidden ambient readings for grouped providers but tracks heading and visible account changes", () => {
    const grouped = groupedClaude();
    const hiddenAmbientChanged = {
      ...grouped,
      windows: [{ tag: "session", percentRemaining: 1, resetAtMs: NOW + 120_000 }],
    };
    expect(railRenderSignature(model({ quota: [hiddenAmbientChanged] }))).toBe(
      railRenderSignature(model({ quota: [grouped] })),
    );
    expect(railRenderSignature(model({ quota: [{ ...grouped, state: "stale" }] }))).not.toBe(
      railRenderSignature(model({ quota: [grouped] })),
    );
  });

  test("changes at stale-age and reset crossings without a source update", () => {
    const read = { mtimeMs: PREVIEW_NOW, contents: JSON.stringify(quotaFixture(2, "healthy")) };
    // The same source read crosses Codex's six-minute measurement limit.
    const beforeNow = PREVIEW_NOW + 4 * 60_000;
    const afterNow = beforeNow + 1;
    const before = model({ quota: reduceQuotaRead(read, beforeNow), now: new Date(beforeNow) });
    const after = model({ quota: reduceQuotaRead(read, afterNow), now: new Date(afterNow) });
    expect(before.quota.find((p) => p.provider === "codex")?.accounts[0]?.state).toBe("ok");
    expect(after.quota.find((p) => p.provider === "codex")?.accounts[0]?.state).toBe("stale");
    expect(railRenderSignature(before)).not.toBe(railRenderSignature(after));

    const staleAccount = quotaAccount({
      state: "stale",
      fetchedAtMs: NOW - 60_000,
      windows: [{ tag: "session", percentRemaining: 55, resetAtMs: NOW + 90_000 }],
    });
    const stale = model({ quota: [quotaPanel({ accounts: [staleAccount] })] });
    expect(railRenderSignature(stale)).not.toBe(railRenderSignature({ ...stale, now: new Date(NOW + 61_000) }));

    const resetting = model({
      quota: [quotaPanel({ windows: [{ tag: "session", percentRemaining: 55, resetAtMs: NOW }] })],
    });
    expect(railRenderSignature(resetting)).not.toBe(railRenderSignature({ ...resetting, now: new Date(NOW - 1) }));
  });
});

test("maps grouped Claude to one provider and two stable account meters", () => {
  const render = quotaRenderModel(groupedClaude());
  expect(render.provider).toBe("claude");
  expect(render.grouped).toBe(true);
  if (!render.grouped) throw new Error("expected grouped Claude render model");
  expect(render.meters.map(({ id, label, active }) => ({ id, label, active }))).toEqual([
    { id: "claude-swap:1", label: "1", active: false },
    { id: "claude-swap:2", label: "2", active: true },
  ]);
  expect(quotaRenderModel(quotaPanel())).toMatchObject({ grouped: false });
});

test("a sole account supplies its own reading to the non-grouped render model", () => {
  const account = quotaAccount({ windows: [{ tag: "session", percentRemaining: 10, resetAtMs: NOW + 90_000 }] });
  const render = quotaRenderModel(quotaPanel({ accounts: [account] }));
  expect(render).toMatchObject({ grouped: false, meter: { bindingIndex: 0, windows: [{ percentRemaining: 10 }] } });
});

test("a sole account applies its own health to the provider section", () => {
  withFakeDocument((root) => {
    renderRail(
      root as unknown as HTMLElement,
      model({ quota: [quotaPanel({ accounts: [quotaAccount({ state: "unavailable", issue: "unavailable" })] })] }),
    );
    expect(descendants(root).find((node) => hasClass(node, "rail-quota"))?.dataset["state"]).toBe("unavailable");
  });
});

test("a reset-crossed healthy meter is visibly historical without hiding its last-good fill", () => {
  withFakeDocument((root) => {
    renderRail(
      root as unknown as HTMLElement,
      model({ quota: [quotaPanel({ windows: [{ tag: "session", percentRemaining: 55, resetAtMs: NOW }] })] }),
    );
    const meter = descendants(root).find((node) => hasClass(node, "quota-single-reading"));
    expect(meter?.dataset["historical"]).toBe("true");
    expect(descendants(meter!).some((node) => hasClass(node, "quota-bar-fill"))).toBe(true);
  });
});

test("the grouped heading carries collection liveness without dimming the account rows", () => {
  withFakeDocument((root) => {
    renderRail(root as unknown as HTMLElement, model({ quota: [groupedClaude()] }));
    const group = descendants(root).find((node) => hasClass(node, "quota-group"));
    const heading = descendants(group!).find((node) => hasClass(node, "quota-provider-head"));
    expect(group?.dataset["state"]).toBeUndefined();
    expect(heading?.dataset["state"]).toBe("ok");
  });
  withFakeDocument((root) => {
    const stale = quotaPanel({ state: "stale", accounts: groupedClaude().accounts });
    renderRail(root as unknown as HTMLElement, model({ quota: [stale] }));
    const group = descendants(root).find((node) => hasClass(node, "quota-group"));
    const heading = descendants(group!).find((node) => hasClass(node, "quota-provider-head"));
    expect(heading?.dataset["state"]).toBe("stale");
    // The render-skip signature must see the group-level dim, or it would not rebuild.
    expect(railRenderSignature(model({ quota: [stale] }))).not.toBe(
      railRenderSignature(model({ quota: [groupedClaude()] })),
    );
  });
});

test("renders one Claude header, two bars, one active marker, and per-account dimming", () => {
  withFakeDocument((root) => {
    renderRail(root as unknown as HTMLElement, model({ quota: [groupedClaude()] }));
    const nodes = descendants(root);
    const headers = nodes.filter((node) => hasClass(node, "quota-provider-head"));
    const accountNodes = nodes.filter((node) => hasClass(node, "quota-account"));
    expect(headers).toHaveLength(1);
    expect(headers[0]?.dataset["state"]).toBe("ok");
    expect(nodes.filter((node) => node.textContent === "Claude")).toHaveLength(1);
    expect(nodes.filter((node) => node.attributes["class"] === "chip-icon")).toHaveLength(1);
    expect(accountNodes.map((node) => node.dataset["state"])).toEqual(["ok", "unavailable"]);
    expect(nodes.filter((node) => hasClass(node, "quota-bar"))).toHaveLength(2);
    expect(nodes.filter((node) => hasClass(node, "quota-bar-fill")).map((node) => node.style["width"])).toEqual([
      "55%",
      "20%",
    ]);
    expect(nodes.filter((node) => hasClass(node, "quota-tick")).map((node) => node.style["left"])).toEqual(["70%"]);
    expect(nodes.filter((node) => hasClass(node, "quota-account-active"))).toHaveLength(1);
    expect(accountNodes.filter((node) => node.dataset["state"] === "unavailable")).toHaveLength(1);
    expect(renderedText(root)).not.toContain("@");
    expect(renderedText(root)).not.toContain("organization");
  });
});

test("an unavailable account keeps its dimmed percent while the binding reset is pending", () => {
  withFakeDocument((root) => {
    renderRail(root as unknown as HTMLElement, model({ quota: [groupedClaude()] }));
    const nodes = descendants(root);
    expect(nodes.filter((node) => hasClass(node, "quota-pct")).map((node) => node.textContent)).toEqual(["55%", "20%"]);
    expect(nodes.filter((node) => hasClass(node, "quota-note")).map((node) => node.textContent)).toEqual(["2m", "2m"]);
    expect(nodes.filter((node) => hasClass(node, "quota-age-cue")).map((node) => node.textContent)).toEqual(["1m old"]);
  });
});

test("an unavailable account drops the percent once the binding reset has passed", () => {
  const spent = quotaPanel({
    accounts: [
      quotaAccount(),
      quotaAccount({
        id: "claude-swap:2",
        label: "2",
        active: true,
        state: "unavailable",
        windows: [{ tag: "session", percentRemaining: 20, resetAtMs: null }],
      }),
    ],
  });
  withFakeDocument((root) => {
    renderRail(root as unknown as HTMLElement, model({ quota: [spent] }));
    const nodes = descendants(root);
    expect(nodes.filter((node) => hasClass(node, "quota-pct")).map((node) => node.textContent)).toEqual(["55%"]);
    expect(nodes.filter((node) => hasClass(node, "quota-note")).map((node) => node.textContent)).toEqual([
      "2m",
      "1m old",
    ]);
    const obsolete = nodes.find((node) => node.dataset["quotaAccount"] === "claude-swap:2");
    expect(descendants(obsolete!).some((node) => hasClass(node, "quota-bar-fill"))).toBe(false);
    expect(descendants(obsolete!).some((node) => hasClass(node, "quota-tick"))).toBe(false);
  });
});

test("groups Claude account meters in one stack after the shared provider header", () => {
  withFakeDocument((root) => {
    renderRail(root as unknown as HTMLElement, model({ quota: [groupedClaude()] }));
    const group = descendants(root).find((node) => hasClass(node, "quota-group"));
    expect(group?.children.map((node) => node.className)).toEqual(["quota-provider-head", "quota-account-stack"]);
    expect(group?.children[1]?.children.map((node) => node.dataset["quotaAccount"])).toEqual([
      "claude-swap:1",
      "claude-swap:2",
    ]);
  });
});

const emptyActivity = (state: "future" | "unmeasured" = "future"): HourlyActivityBucket[] =>
  Array.from({ length: 24 }, (_, hour) => ({ hour, state, tokens: null }));

const activity = (): NonNullable<Extract<TokenUsageRailModel, { state: "ok" | "stale" }>["activity"]> => {
  const today = emptyActivity();
  today[0] = { hour: 0, state: "measured", tokens: 10 };
  today[1] = { hour: 1, state: "current", tokens: 20 };
  const yesterday = emptyActivity("unmeasured");
  yesterday[0] = { hour: 0, state: "measured", tokens: 5 };
  yesterday[1] = { hour: 1, state: "measured", tokens: 15 };
  return { today, yesterday, yMax: 20 };
};

const visibleTokens = (): Extract<TokenUsageRailModel, { state: "ok" | "stale" }> => ({
  state: "ok",
  totalTokens: 562_700_000,
  yesterdayTotalTokens: 897_400_000,
  hour: { tokens: 31_100_000, trend: "up" },
  tenMin: { tokens: 12_200_000, trend: "up" },
  activity: activity(),
});

describe("token block layout", () => {
  test("stacks the two rates in a column beside the activity chart, no separator", () => {
    withFakeDocument((root) => {
      renderRail(root as unknown as HTMLElement, model({ tokens: visibleTokens() }));
      expect(root.children.map((node) => node.className)).toEqual([
        "rail-tokens",
        "rail-unread active",
        "rail-quota-zone",
      ]);
      const tokens = descendants(root).find((node) => node.className === "rail-tokens");
      expect(tokens?.children.map((node) => node.className)).toEqual(["tokens-today", "tokens-flow"]);
      const flow = tokens?.children[1];
      expect(flow?.children.map((node) => node.className)).toEqual(["tokens-rate", "rail-token-activity"]);
      expect(flow?.children[0]?.children).toHaveLength(2);
      expect(descendants(root).some((node) => node.className === "tokens-rate-sep")).toBe(false);
      expect(renderedText(root)).toContain("562.7M today");
      expect(renderedText(root)).toContain("↑ 31.1M/hr");
      expect(renderedText(root)).toContain("↑ 12.2M/10m");
    });
  });

  test("renders today bars over yesterday segments in the fixed chart box", () => {
    withFakeDocument((root) => {
      renderRail(root as unknown as HTMLElement, model({ tokens: visibleTokens() }));
      const nodes = descendants(root);
      const chart = nodes.find((node) => hasClass(node, "rail-token-activity"));
      const svg = nodes.find((node) => node.tagName === "svg");
      const svgHasClass = (node: (typeof nodes)[number], name: string): boolean =>
        node.attributes["class"]?.split(/\s+/u).includes(name) ?? false;
      const yesterday = nodes.filter((node) => svgHasClass(node, "token-activity-yesterday"));
      const bars = nodes.filter((node) => svgHasClass(node, "token-activity-bar"));
      expect(chart).toBeDefined();
      expect(chart?.listeners).toEqual({});
      expect(svg?.attributes["viewBox"]).toBe("0 0 500 84");
      expect(yesterday).toHaveLength(1);
      expect(bars).toHaveLength(2);
      expect(svgHasClass(bars[1]!, "current")).toBe(true);
      if (svg === undefined || yesterday[0] === undefined || bars[0] === undefined) {
        throw new Error("expected activity SVG, yesterday segment, and today bar");
      }
      expect(svg.children.indexOf(yesterday[0])).toBeLessThan(svg.children.indexOf(bars[0]));
    });
  });

  test("renders sparse clock labels and no in-chart yda marker; omits the chart without activity", () => {
    withFakeDocument((root) => {
      renderRail(root as unknown as HTMLElement, model({ tokens: visibleTokens() }));
      const svgHasClass = (node: ReturnType<typeof descendants>[number], name: string): boolean =>
        node.attributes["class"]?.split(/\s+/u).includes(name) ?? false;
      expect(
        descendants(root)
          .filter((node) => svgHasClass(node, "token-activity-axis"))
          .map((node) => node.textContent),
      ).toEqual(["12a", "12p", "12a"]);
      expect(descendants(root).some((node) => svgHasClass(node, "token-activity-yda"))).toBe(false);
    });
    withFakeDocument((root) => {
      renderRail(root as unknown as HTMLElement, model({ tokens: { ...visibleTokens(), activity: null } }));
      expect(descendants(root).some((node) => hasClass(node, "rail-token-activity"))).toBe(false);
    });
  });

  test("today-only activity renders no yesterday line", () => {
    withFakeDocument((root) => {
      const todayOnly = activity();
      todayOnly.yesterday = null;
      renderRail(root as unknown as HTMLElement, model({ tokens: { ...visibleTokens(), activity: todayOnly } }));
      const svgClasses = descendants(root).map((node) => node.attributes["class"] ?? "");
      expect(svgClasses.some((value) => value.includes("token-activity-yesterday"))).toBe(false);
    });
  });

  test("the rail signature tracks activity coverage and the current marker", () => {
    const before = visibleTokens();
    const afterActivity = activity();
    afterActivity.today[2] = { hour: 2, state: "current", tokens: 4 };
    afterActivity.today[1] = { hour: 1, state: "measured", tokens: 20 };
    const after = { ...visibleTokens(), activity: afterActivity };
    expect(railRenderSignature(model({ tokens: after }))).not.toBe(railRenderSignature(model({ tokens: before })));
  });

  test("the top line carries yesterday's total next to today's", () => {
    withFakeDocument((root) => {
      renderRail(root as unknown as HTMLElement, model({ tokens: visibleTokens() }));
      const today = descendants(root).find((node) => node.className === "tokens-today");
      const sep = descendants(root).find((node) => node.className === "tokens-yda-sep");
      const yda = descendants(root).find((node) => node.className === "tokens-yda");
      expect(yda?.textContent).toBe("897.4M yda");
      expect(sep?.textContent).toBe(" · ");
      expect(today?.children.map((node) => node.className)).toEqual(["tokens-yda-sep", "tokens-yda"]);
      expect(renderedText(root)).toContain("562.7M today");
    });
  });

  test("omits the yesterday fragment when there is no yesterday total", () => {
    withFakeDocument((root) => {
      renderRail(root as unknown as HTMLElement, model({ tokens: { ...visibleTokens(), yesterdayTotalTokens: null } }));
      expect(descendants(root).some((node) => node.className === "tokens-yda")).toBe(false);
      expect(renderedText(root)).not.toContain("yda");
    });
  });

  test("the rail signature tracks the yesterday total", () => {
    const base = visibleTokens();
    expect(railRenderSignature(model({ tokens: { ...base, yesterdayTotalTokens: 897_400_001 } }))).not.toBe(
      railRenderSignature(model({ tokens: base })),
    );
  });
});

test("the rail carries no pager: tokens, unread, quota only", () => {
  withFakeDocument((root) => {
    renderRail(root as unknown as HTMLElement, model({ tokens: visibleTokens() }));
    expect(root.children.map((node) => node.className.split(" ")[0])).toEqual([
      "rail-tokens",
      "rail-unread",
      "rail-quota-zone",
    ]);
  });
});

test("quota sections sit inside one flex zone after unread", () => {
  withFakeDocument((root) => {
    renderRail(root as unknown as HTMLElement, model({ quota: [quotaPanel(), quotaPanel({ provider: "codex" })] }));
    const zone = descendants(root).find((node) => node.className === "rail-quota-zone");
    expect(zone?.children.every((node) => hasClass(node, "rail-quota") && hasClass(node, "quota-single"))).toBe(true);
    const ambientMeter = descendants(zone!).find((node) => hasClass(node, "quota-single-reading"));
    expect(ambientMeter?.dataset["quotaProvider"]).toBe("claude");
    expect(ambientMeter?.dataset["quotaAccount"]).toBeUndefined();
    expect(root.children.map((node) => node.className.split(" ")[0])).toEqual(["rail-unread", "rail-quota-zone"]);
  });
});

describe("inline quota account rows", () => {
  test("renders one counted provider heading and targeted native rows for grouped Claude and Codex", () => {
    const codex = quotaPanel({
      provider: "codex",
      accounts: [
        quotaAccount({ id: "codexbar:one", label: "1", active: false }),
        quotaAccount({ id: "codexbar:two", label: "2", active: null }),
      ],
    });
    withFakeDocument((root) => {
      renderRail(root as unknown as HTMLElement, model({ quota: [groupedClaude(), codex] }));
      const nodes = descendants(root);
      const headings = nodes.filter((node) => hasClass(node, "quota-provider-head"));
      const rows = nodes.filter((node) => hasClass(node, "quota-account"));
      expect(
        headings.map((node) => descendants(node).find((child) => hasClass(child, "quota-account-count"))?.textContent),
      ).toEqual(["2 accounts", "2 accounts"]);
      const chips = headings.map((node) => descendants(node).find((child) => hasClass(child, "quota-chip")));
      expect(chips.map((chip) => chip?.textContent)).toEqual([null, null]);
      expect(chips.map((chip) => chip?.children[0]?.children.map((path) => path.attributes["d"]))).toEqual(
        [QUOTA_PROVIDER_ICONS.claude, QUOTA_PROVIDER_ICONS.codex].map((icon) => icon?.paths.slice()),
      );
      expect(rows).toHaveLength(4);
      expect(
        rows.map((node) => ({
          type: node.type,
          provider: node.dataset["quotaProvider"],
          account: node.dataset["quotaAccount"],
        })),
      ).toEqual([
        { type: "button", provider: "claude", account: "claude-swap:1" },
        { type: "button", provider: "claude", account: "claude-swap:2" },
        { type: "button", provider: "codex", account: "codexbar:one" },
        { type: "button", provider: "codex", account: "codexbar:two" },
      ]);
      expect(
        rows.map((node) => {
          const label = descendants(node).find((child) => hasClass(child, "quota-account-label"));
          return label?.children[1]?.textContent;
        }),
      ).toEqual(["1", "2", "1", "2"]);
      expect(nodes.filter((node) => hasClass(node, "quota-account-active"))).toHaveLength(1);
    });
  });

  test("uses a sole account's own target, measurement, and issue", () => {
    const account = quotaAccount({
      id: "codexbar:sole",
      label: "7",
      issue: "auth_required",
      state: "unavailable",
      windows: [{ tag: "weekly", percentRemaining: 10, resetAtMs: NOW + 90_000 }],
    });
    withFakeDocument((root) => {
      renderRail(
        root as unknown as HTMLElement,
        model({ quota: [quotaPanel({ provider: "codex", accounts: [account] })] }),
      );
      const button = descendants(root).find((node) => hasClass(node, "quota-single-reading"));
      expect(button?.type).toBe("button");
      expect(button?.dataset["quotaProvider"]).toBe("codex");
      expect(button?.dataset["quotaAccount"]).toBe("codexbar:sole");
      expect(renderedText(button!)).toContain("Sign in again");
      expect(renderedText(button!)).not.toContain("55%");
      expect(descendants(button!).some((node) => hasClass(node, "quota-bar-fill"))).toBe(false);
      expect(descendants(button!).some((node) => hasClass(node, "quota-tick"))).toBe(false);
    });
  });

  test("keeps a healthy row independent from an unavailable sibling and orders its readout", () => {
    const healthy = quotaAccount({
      windows: [
        { tag: "session", percentRemaining: 55, resetAtMs: NOW + 90_000 },
        { tag: "weekly", percentRemaining: 70, resetAtMs: null },
      ],
    });
    withFakeDocument((root) => {
      const grouped = quotaPanel({ accounts: [healthy, groupedClaude().accounts[1]!] });
      renderRail(root as unknown as HTMLElement, model({ quota: [grouped] }));
      const healthyRow = descendants(root).find((node) => node.dataset["quotaAccount"] === "claude-swap:1");
      const rowNodes = descendants(healthyRow!);
      const note = rowNodes.find((node) => hasClass(node, "quota-note"));
      const percent = rowNodes.find((node) => hasClass(node, "quota-pct"));
      expect(healthyRow?.dataset["historical"]).toBe("false");
      expect(note?.textContent).toBe("2m");
      expect(percent?.textContent).toBe("55%");
      expect(rowNodes.indexOf(note!)).toBeLessThan(rowNodes.indexOf(percent!));
      expect(rowNodes.filter((node) => hasClass(node, "quota-tick")).map((node) => node.style["background"])).toEqual([
        "#94a3b8",
      ]);
    });
  });

  test("uses the explicit density values as CSS-variable boundaries", () => {
    withFakeDocument((root) => {
      renderRail(root as unknown as HTMLElement, model({ quotaDensity: "comfortable" }));
      const zone = descendants(root).find((node) => hasClass(node, "rail-quota-zone"));
      expect(zone?.style["--quota-scale"]).toBe(String(QUOTA_DENSITY_PRESETS.comfortable.scale));
      expect(zone?.style["--quota-row-height"]).toBe("5.555555555555555vh");
      expect(zone?.style["--quota-provider-gap"]).toBe("2.2222222222222223vh");
    });
  });

  test("renders Antigravity 4-window panel with AGY label, binding tag, and details sheet windows", () => {
    const agyPanel = quotaPanel({
      provider: "agy",
      windows: [
        { tag: "Gemini 5h", percentRemaining: 80, resetAtMs: NOW + 5 * 3_600_000 },
        { tag: "Gemini wk", percentRemaining: 90, resetAtMs: NOW + 7 * 86_400_000 },
        { tag: "Claude/GPT 5h", percentRemaining: 40, resetAtMs: NOW + 4 * 3_600_000 },
        { tag: "Claude/GPT wk", percentRemaining: 65, resetAtMs: NOW + 7 * 86_400_000 },
      ],
      bindingIndex: 2,
    });
    withFakeDocument((root) => {
      renderRail(root as unknown as HTMLElement, model({ quota: [agyPanel] }));
      const text = renderedText(root);
      expect(text).toContain("AGY");
      expect(text).toContain("Claude/GPT 5h");
      expect(text).toContain("40%");
    });
    const details = quotaDetailsModel([agyPanel], { provider: "agy", accountId: null }, NOW);
    expect(details?.title).toBe("AGY quota");
    expect(details?.windows.map((w) => w.tag)).toEqual(["Gemini 5h", "Gemini wk", "Claude/GPT 5h", "Claude/GPT wk"]);
  });

  test("reuses the mounted .rail-quota-zone DOM node in place across renderRail rebuilds to preserve scrollTop", () => {
    withFakeDocument((root) => {
      renderRail(root as unknown as HTMLElement, model({ tokens: visibleTokens() }));
      const zoneBefore = root.children.find((node) => node.className === "rail-quota-zone");
      if (zoneBefore === undefined) throw new Error("expected .rail-quota-zone");
      zoneBefore.scrollTop = 148;

      renderRail(
        root as unknown as HTMLElement,
        model({
          tokens: visibleTokens(),
          unreadCount: 5,
          quotaDensity: "compact",
          now: new Date(NOW + 60_000),
        }),
      );
      const zoneAfter = root.children.find((node) => node.className === "rail-quota-zone");
      expect(zoneAfter).toBe(zoneBefore);
      expect(zoneAfter?.scrollTop).toBe(148);
      expect(zoneAfter?.dataset["density"]).toBe("compact");
    });
  });

  test("the cascade reading of a selector keeps a contextual override out of the base layout", () => {
    const css =
      "\n.rail-quota-zone { overflow-y: auto; }\nbody[data-portable] .rail-quota-zone { overflow-y: hidden; }\n";
    expect(effectiveDeclarations(css, ".rail-quota-zone")["overflow-y"]).toBe("auto");
    expect(effectiveDeclarations(css, ".rail-quota-zone", "body[data-portable]")["overflow-y"]).toBe("hidden");
  });

  test("pins the rail header blocks and scrolls the quota zone in both the standard and portable layouts", () => {
    const css = readFileSync(join(import.meta.dir, "..", "app", "styles.css"), "utf8");

    for (const context of ["", "body[data-portable]"]) {
      expect(effectiveDeclarations(css, "#rail", context)).toMatchObject({
        "justify-content": "flex-start",
        "min-height": "0",
        overflow: "hidden",
      });
      expect(effectiveDeclarations(css, ".rail-tokens", context)["flex-shrink"]).toBe("0");
      expect(effectiveDeclarations(css, ".rail-unread", context)["flex-shrink"]).toBe("0");
      expect(effectiveDeclarations(css, ".rail-quota-zone", context)).toMatchObject({
        "min-height": "0",
        "overflow-y": "auto",
      });

      // "Claude/GPT 5h" is the widest quota tag; it needs ~144px of the 2560px reference rail to avoid ellipsis.
      const maxWidth = effectiveDeclarations(css, ".quota-single-reading .quota-tag", context)["max-width"] ?? "";
      const scale = Number(/([\d.]+)vw/u.exec(maxWidth)?.[1] ?? "NaN");
      expect(scale).not.toBeNaN();
      expect((scale / 100) * 2560).toBeGreaterThanOrEqual(144);
    }
  });
});
