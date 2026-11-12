import { describe, expect, test } from "bun:test";
import {
  drawChipMark,
  modelLabel,
  PROVIDER_ICONS,
  PROVIDER_LETTERS,
  type ProviderIcon,
  QUOTA_PROVIDER_ICONS,
} from "../app/src/provider-marks";
import { PROVIDER_KEYS } from "../src/protocol";
import { QUOTA_PROVIDER_KEYS } from "../src/quota-snapshot";
import { FakeElement, withFakeDocument } from "./support/fake-dom";

describe("modelLabel", () => {
  test("strips one known vendor prefix", () => {
    expect(modelLabel("claude-fable-5", 10)).toBe("fable-5");
    expect(modelLabel("gpt-5.6-luna", 10)).toBe("5.6-luna");
    expect(modelLabel("zai/glm-5.3", 10)).toBe("glm-5.3");
    expect(modelLabel("openai/o3", 10)).toBe("o3");
    expect(modelLabel("grok-4.6", 10)).toBe("4.6");
    expect(modelLabel("gemini-3.1-pro", 10)).toBe("3.1-pro");
  });

  test("keeps an unprefixed id", () => {
    expect(modelLabel("k3", 10)).toBe("k3");
  });

  test("keeps the raw id when stripping would empty it", () => {
    expect(modelLabel("gpt-", 10)).toBe("gpt-");
    expect(modelLabel("claude-", 10)).toBe("claude-");
  });

  test("caps by code points with an ellipsis", () => {
    expect(modelLabel("someverylongmodel", 10)).toBe("someveryl…");
    expect(modelLabel("someverylongmodel", 6)).toBe("somev…");
    expect(modelLabel("k3", 6)).toBe("k3");
  });

  test("counts code points, not UTF-16 code units", () => {
    expect(modelLabel("🚀🚀🚀🚀🚀🚀", 3)).toBe("🚀🚀…");
  });
});

describe("PROVIDER_LETTERS", () => {
  test("maps every provider to its chip letter", () => {
    expect(PROVIDER_LETTERS).toEqual({
      claude: "C",
      codex: "X",
      kimi: "K",
      pi: "P",
      omp: "O",
      zcode: "Z",
      deepseek: "D",
      grok: "G",
      qwen: "Q",
      evener: "E",
      agy: "A",
    });
  });
});

describe("PROVIDER_ICONS", () => {
  test("gives every harness but Evener its brand mark", () => {
    expect(Object.keys(PROVIDER_ICONS).sort()).toEqual(PROVIDER_KEYS.filter((key) => key !== "evener").sort());
  });

  test("the GLM quota chip wears ZCode's Z.ai mark, and shared harnesses share one mark", () => {
    expect(Object.keys(QUOTA_PROVIDER_ICONS).sort()).toEqual([...QUOTA_PROVIDER_KEYS].sort());
    expect(QUOTA_PROVIDER_ICONS.claude).toBe(PROVIDER_ICONS.claude);
    expect(QUOTA_PROVIDER_ICONS.codex).toBe(PROVIDER_ICONS.codex);
    expect(QUOTA_PROVIDER_ICONS.kimi).toBe(PROVIDER_ICONS.kimi);
    expect(QUOTA_PROVIDER_ICONS.zai).toBe(PROVIDER_ICONS.zcode);
    expect(QUOTA_PROVIDER_ICONS.qwen).toBe(PROVIDER_ICONS.qwen);
    expect(QUOTA_PROVIDER_ICONS.agy).toBe(PROVIDER_ICONS.agy);
  });

  test("every mark is square, colorless path data the chip can tint", () => {
    const icons: ProviderIcon[] = [...Object.values(PROVIDER_ICONS), ...Object.values(QUOTA_PROVIDER_ICONS)];
    for (const icon of icons) {
      expect(Object.keys(icon).sort()).toEqual(["fillRule", "paths", "viewBox"]);
      const box = icon.viewBox.split(" ").map(Number);
      expect(box).toHaveLength(4);
      expect(box.every(Number.isFinite)).toBe(true);
      expect(box[2]).toBeGreaterThan(0);
      expect(box[2]).toBe(box[3] as number);
      expect(icon.paths.length).toBeGreaterThan(0);
      for (const d of icon.paths) expect(d).toMatch(/^M[\d.\s,-]/u);
    }
  });
});

describe("drawChipMark", () => {
  const icon: ProviderIcon = { viewBox: "0 0 24 24", fillRule: "evenodd", paths: ["M1 1h2v2z", "M4 4h2v2z"] };

  test("draws an icon as a decorative inline SVG in the chip's text color, with no letter", () => {
    withFakeDocument(() => {
      const chip = new FakeElement("span");
      drawChipMark(chip as unknown as HTMLElement, icon, "C");
      expect(chip.textContent).toBeNull();
      expect(chip.children).toHaveLength(1);
      const svg = chip.children[0] as FakeElement;
      expect(svg.tagName).toBe("svg");
      expect(svg.attributes).toEqual({
        class: "chip-icon",
        viewBox: "0 0 24 24",
        fill: "currentColor",
        "fill-rule": "evenodd",
        "aria-hidden": "true",
      });
      expect(svg.children.map((path) => [path.tagName, path.attributes["d"]])).toEqual([
        ["path", "M1 1h2v2z"],
        ["path", "M4 4h2v2z"],
      ]);
    });
  });

  test("falls back to the letter when the harness has no mark", () => {
    withFakeDocument(() => {
      const chip = new FakeElement("span");
      drawChipMark(chip as unknown as HTMLElement, null, "E");
      expect(chip.textContent).toBe("E");
      expect(chip.children).toHaveLength(0);
    });
  });
});
