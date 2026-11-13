import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const AGY_PLUGIN_DIR_NAME = "dealerboard";
export const AGY_PLUGIN_MANIFEST_NAME = "plugin.json";
export const AGY_PLUGIN_HOOKS_NAME = "hooks.json";
export const AGY_PLUGIN_MANAGED_KEYWORD = "x-dealerboard-managed-v1";
export const AGY_PLUGIN_FILE_MODE = 0o600;

const EXECUTABLE_TOKEN = "__DEALERBOARD_EXECUTABLE__";

/** Escape a value so a POSIX shell reads it literally inside a double-quoted word. */
const shellDoubleQuoted = (value: string): string => value.replace(/[\\$`"]/gu, (char) => `\\${char}`);

export type AgyPluginInstallOutcome = "installed" | "skipped-no-gemini-home" | "skipped-user-content" | "unchanged";

export const isManagedAgyPluginManifest = (contents: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(contents);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return false;
    }
    const keywords = (parsed as Record<string, unknown>)["keywords"];
    return Array.isArray(keywords) && keywords.includes(AGY_PLUGIN_MANAGED_KEYWORD);
  } catch {
    return false;
  }
};

export const installAgyPlugin = (options: {
  geminiRoot: string;
  pluginTemplate: string;
  hooksTemplate: string;
  executable: string;
}): AgyPluginInstallOutcome => {
  if (!existsSync(options.geminiRoot)) {
    return "skipped-no-gemini-home";
  }
  if (!isManagedAgyPluginManifest(options.pluginTemplate) || !options.hooksTemplate.includes(EXECUTABLE_TOKEN)) {
    throw new Error("agy plugin templates are missing the managed keyword or executable token");
  }

  const pluginDir = join(options.geminiRoot, "config", "plugins", AGY_PLUGIN_DIR_NAME);
  const manifestPath = join(pluginDir, AGY_PLUGIN_MANIFEST_NAME);
  const hooksPath = join(pluginDir, AGY_PLUGIN_HOOKS_NAME);

  const manifestExists = existsSync(manifestPath);
  const hooksExists = existsSync(hooksPath);
  if (manifestExists) {
    if (!isManagedAgyPluginManifest(readFileSync(manifestPath, "utf8"))) {
      return "skipped-user-content";
    }
  } else if (hooksExists) {
    return "skipped-user-content";
  }

  const escapedExecutable = JSON.stringify(shellDoubleQuoted(options.executable)).slice(1, -1);
  const renderedManifest = options.pluginTemplate;
  const renderedHooks = options.hooksTemplate.split(EXECUTABLE_TOKEN).join(escapedExecutable);

  if (
    manifestExists &&
    hooksExists &&
    readFileSync(manifestPath, "utf8") === renderedManifest &&
    readFileSync(hooksPath, "utf8") === renderedHooks
  ) {
    return "unchanged";
  }

  mkdirSync(pluginDir, { recursive: true });
  const tempHooks = join(pluginDir, `.${AGY_PLUGIN_HOOKS_NAME}.tmp-${process.pid}`);
  writeFileSync(tempHooks, renderedHooks, { mode: AGY_PLUGIN_FILE_MODE });
  renameSync(tempHooks, hooksPath);

  const tempManifest = join(pluginDir, `.${AGY_PLUGIN_MANIFEST_NAME}.tmp-${process.pid}`);
  writeFileSync(tempManifest, renderedManifest, { mode: AGY_PLUGIN_FILE_MODE });
  renameSync(tempManifest, manifestPath);
  return "installed";
};
