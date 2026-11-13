import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGY_PLUGIN_MANAGED_KEYWORD,
  installAgyPlugin,
  isManagedAgyPluginManifest,
} from "../scripts/agy-plugin-install";

const REPO_ROOT = join(import.meta.dir, "..");
const PLUGIN_TEMPLATE = () => readFileSync(join(REPO_ROOT, "extensions/agy/plugin.json"), "utf8");
const HOOKS_TEMPLATE = () => readFileSync(join(REPO_ROOT, "extensions/agy/hooks.json"), "utf8");
const EXEC_WITH_SPACES = "/Users/example/Library/Application Support/com.drewritter.dealerboard/bin/dealerboard";

describe("installAgyPlugin", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "dealerboard-agy-plugin-"));
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("skips when ~/.gemini does not exist", () => {
    const geminiRoot = join(tempRoot, ".gemini");
    expect(
      installAgyPlugin({
        geminiRoot,
        pluginTemplate: PLUGIN_TEMPLATE(),
        hooksTemplate: HOOKS_TEMPLATE(),
        executable: EXEC_WITH_SPACES,
      }),
    ).toBe("skipped-no-gemini-home");
    expect(existsSync(geminiRoot)).toBe(false);
  });

  test("installs 0600 plugin.json and hooks.json with quoted executable path, reports unchanged on repeat, and upgrades when executable changes", () => {
    const geminiRoot = join(tempRoot, ".gemini");
    mkdirSync(geminiRoot, { recursive: true });
    const first = installAgyPlugin({
      geminiRoot,
      pluginTemplate: PLUGIN_TEMPLATE(),
      hooksTemplate: HOOKS_TEMPLATE(),
      executable: EXEC_WITH_SPACES,
    });
    expect(first).toBe("installed");

    const pluginDir = join(geminiRoot, "config", "plugins", "dealerboard");
    const pluginJsonPath = join(pluginDir, "plugin.json");
    const hooksJsonPath = join(pluginDir, "hooks.json");
    expect(statSync(pluginJsonPath).mode & 0o777).toBe(0o600);
    expect(statSync(hooksJsonPath).mode & 0o777).toBe(0o600);

    const manifest = JSON.parse(readFileSync(pluginJsonPath, "utf8")) as { keywords: string[] };
    expect(manifest.keywords).toContain(AGY_PLUGIN_MANAGED_KEYWORD);
    expect(isManagedAgyPluginManifest(readFileSync(pluginJsonPath, "utf8"))).toBe(true);

    const hooks = JSON.parse(readFileSync(hooksJsonPath, "utf8")) as {
      dealerboard: {
        SessionStart: Array<{ command: string; timeout: number }>;
        PreInvocation: Array<{ command: string; timeout: number }>;
        PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string; timeout: number }> }>;
        PostToolUse: Array<{ matcher: string; hooks: Array<{ command: string; timeout: number }> }>;
        Stop: Array<{ command: string; timeout: number }>;
      };
    };
    expect(Object.keys(hooks.dealerboard).sort()).toEqual([
      "PostToolUse",
      "PreInvocation",
      "PreToolUse",
      "SessionStart",
      "Stop",
    ]);
    const expectedCommand = `"${EXEC_WITH_SPACES}" event agy`;
    expect(hooks.dealerboard.SessionStart[0]?.command).toBe(expectedCommand);
    expect(hooks.dealerboard.PreInvocation[0]?.command).toBe(expectedCommand);
    expect(hooks.dealerboard.PreToolUse[0]?.matcher).toBe("ask_question");
    expect(hooks.dealerboard.PreToolUse[0]?.hooks[0]?.command).toBe(expectedCommand);
    expect(hooks.dealerboard.PostToolUse[0]?.matcher).toBe("*");
    expect(hooks.dealerboard.PostToolUse[0]?.hooks[0]?.command).toBe(expectedCommand);
    expect(hooks.dealerboard.Stop[0]?.command).toBe(expectedCommand);

    const agyBin = Bun.which("agy");
    if (agyBin !== null) {
      const validation = spawnSync(agyBin, ["plugin", "validate", pluginDir], { encoding: "utf8" });
      const combined = `${validation.stdout}${validation.stderr}`;
      expect(validation.status).toBe(0);
      expect(combined).not.toContain("⚠");
      expect(combined).toContain("✔ Validation passed");
    }

    const pinned = new Date(1_000_000_000_000);
    utimesSync(pluginJsonPath, pinned, pinned);
    utimesSync(hooksJsonPath, pinned, pinned);

    const second = installAgyPlugin({
      geminiRoot,
      pluginTemplate: PLUGIN_TEMPLATE(),
      hooksTemplate: HOOKS_TEMPLATE(),
      executable: EXEC_WITH_SPACES,
    });
    expect(second).toBe("unchanged");
    expect(statSync(pluginJsonPath).mtimeMs).toBe(pinned.getTime());
    expect(statSync(hooksJsonPath).mtimeMs).toBe(pinned.getTime());
    expect(readdirSync(pluginDir).sort()).toEqual(["hooks.json", "plugin.json"]);

    const upgradedExec = "/usr/local/bin/dealerboard";
    const third = installAgyPlugin({
      geminiRoot,
      pluginTemplate: PLUGIN_TEMPLATE(),
      hooksTemplate: HOOKS_TEMPLATE(),
      executable: upgradedExec,
    });
    expect(third).toBe("installed");
    expect(readFileSync(hooksJsonPath, "utf8")).toContain(`"\\"${upgradedExec}\\" event agy"`);
  });

  test("refuses to overwrite unmanaged plugin.json or orphan hooks.json", () => {
    const geminiRoot = join(tempRoot, ".gemini");
    const pluginDir = join(geminiRoot, "config", "plugins", "dealerboard");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "hooks.json"), '{"user":true}\n');

    expect(
      installAgyPlugin({
        geminiRoot,
        pluginTemplate: PLUGIN_TEMPLATE(),
        hooksTemplate: HOOKS_TEMPLATE(),
        executable: EXEC_WITH_SPACES,
      }),
    ).toBe("skipped-user-content");
    expect(readFileSync(join(pluginDir, "hooks.json"), "utf8")).toBe('{"user":true}\n');

    writeFileSync(join(pluginDir, "plugin.json"), '{"name":"dealerboard","version":"1.0.0","keywords":["custom"]}\n');
    expect(
      installAgyPlugin({
        geminiRoot,
        pluginTemplate: PLUGIN_TEMPLATE(),
        hooksTemplate: HOOKS_TEMPLATE(),
        executable: EXEC_WITH_SPACES,
      }),
    ).toBe("skipped-user-content");

    writeFileSync(join(pluginDir, "plugin.json"), "not-json{");
    expect(
      installAgyPlugin({
        geminiRoot,
        pluginTemplate: PLUGIN_TEMPLATE(),
        hooksTemplate: HOOKS_TEMPLATE(),
        executable: EXEC_WITH_SPACES,
      }),
    ).toBe("skipped-user-content");
  });

  test("throws when templates omit the managed keyword or executable token", () => {
    const geminiRoot = join(tempRoot, ".gemini");
    mkdirSync(geminiRoot, { recursive: true });

    expect(() =>
      installAgyPlugin({
        geminiRoot,
        pluginTemplate: '{"name":"dealerboard","version":"1.0.0","keywords":["dealerboard"]}\n',
        hooksTemplate: HOOKS_TEMPLATE(),
        executable: EXEC_WITH_SPACES,
      }),
    ).toThrow();

    expect(() =>
      installAgyPlugin({
        geminiRoot,
        pluginTemplate: PLUGIN_TEMPLATE(),
        hooksTemplate: '{"dealerboard":{"hooks":{}}}\n',
        executable: EXEC_WITH_SPACES,
      }),
    ).toThrow();
  });

  test("installs a hook command that the shell resolves to the exact executable path when the path holds metacharacters", () => {
    const geminiRoot = join(tempRoot, ".gemini");
    mkdirSync(geminiRoot, { recursive: true });
    const oddDir = join(tempRoot, 'a $dollar `tick` "dq" back\\slash');
    mkdirSync(oddDir, { recursive: true });
    const stubExecutable = join(oddDir, "dealerboard");
    writeFileSync(stubExecutable, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(stubExecutable, 0o755);

    expect(
      installAgyPlugin({
        geminiRoot,
        pluginTemplate: PLUGIN_TEMPLATE(),
        hooksTemplate: HOOKS_TEMPLATE(),
        executable: stubExecutable,
      }),
    ).toBe("installed");

    const hooks = JSON.parse(
      readFileSync(join(geminiRoot, "config", "plugins", "dealerboard", "hooks.json"), "utf8"),
    ) as { dealerboard: { SessionStart: Array<{ command: string }> } };
    const run = spawnSync("sh", ["-c", hooks.dealerboard.SessionStart[0]?.command ?? ""], {
      encoding: "utf8",
      input: "",
    });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("event\nagy\n");
  });
});
