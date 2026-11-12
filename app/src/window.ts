/**
 * Pins the frameless window onto the Xeneon Edge. Detection prefers the
 * EDID model string, falling back to the exact physical resolution (physical
 * size is scaling-independent, so a HiDPI 1280x360 mode still matches). A
 * 5s re-pin interval covers panel reconnects; with no strip attached the
 * window is left alone as a normal floating window. An iPhone capturing the
 * board in MeowDisplay temporarily owns its placement until disconnect.
 * The same poll mirrors native fullscreen state onto body[data-fullscreen], the stylesheet's cue
 * to trade the menu-bar clearance for centered padding.
 */

import {
  availableMonitors,
  currentMonitor,
  getCurrentWindow,
  LogicalPosition,
  LogicalSize,
  type Monitor,
} from "@tauri-apps/api/window";
import { meowDisplayBoardSelected } from "./bridge";
import { isStripMonitor } from "./monitors";

const REPIN_INTERVAL_MS = 5000;
const SELECTION_INTERVAL_MS = 750;
const DUO_WIDTH = 1426;
const DUO_HEIGHT = 1003;

type Point = { readonly x: number; readonly y: number };
type Dimensions = { readonly width: number; readonly height: number };
type WindowGeometry = { readonly position: Point; readonly size: Dimensions };

/**
 * A monitor's frame in logical pixels, divided by its own scale factor.
 * Monitor frames arrive physical, but plain physical values fed to
 * setPosition/setSize are interpreted against the window's CURRENT display —
 * from the 2x main display the strip's coordinates would halve, landing the
 * window mid-main at half size, and the re-pin loop never converges. Logical
 * coordinates are scale-independent, so the move lands regardless of where
 * the window starts.
 */
export const logicalPinFrame = (monitor: {
  position: Point;
  size: Dimensions;
  scaleFactor: number;
}): WindowGeometry => ({
  position: { x: monitor.position.x / monitor.scaleFactor, y: monitor.position.y / monitor.scaleFactor },
  size: { width: monitor.size.width / monitor.scaleFactor, height: monitor.size.height / monitor.scaleFactor },
});

/** Fit the unfolded receiver on the window's existing display, clear of the Dock and menu bar. */
export const portableWindowFrame = (area: WindowGeometry): WindowGeometry => {
  const scale = Math.min(1, area.size.width / DUO_WIDTH, area.size.height / DUO_HEIGHT);
  const width = Math.round(DUO_WIDTH * scale);
  const height = Math.round(DUO_HEIGHT * scale);
  return {
    position: {
      x: area.position.x + Math.round((area.size.width - width) / 2),
      y: area.position.y + Math.round((area.size.height - height) / 2),
    },
    size: { width, height },
  };
};

/**
 * Reflects native-fullscreen state onto the body for the stylesheet's
 * clearance switch: fullscreen has no menu-bar overlay, so #board and #rail
 * swap their 44px dodge for centered padding. An unknown state (a failed
 * isFullscreen read) keeps the last applied layout rather than flapping it.
 */
export const applyFullscreenLayout = (
  target: { dataset: Record<string, string | undefined> },
  isFullscreen: boolean | null,
): void => {
  if (isFullscreen === null) {
    return;
  }
  if (isFullscreen) {
    target.dataset["fullscreen"] = "true";
  } else {
    delete target.dataset["fullscreen"];
  }
};

export const stripWindowNeedsPin = (
  isFullscreen: boolean,
  position: Point,
  size: Dimensions,
  strip: WindowGeometry,
): boolean =>
  !isFullscreen &&
  (position.x !== strip.position.x ||
    position.y !== strip.position.y ||
    size.width !== strip.size.width ||
    size.height !== strip.size.height);

const findStripMonitor = async (): Promise<Monitor | undefined> =>
  (await availableMonitors()).find((monitor) =>
    isStripMonitor({ name: monitor.name, width: monitor.size.width, height: monitor.size.height }),
  );

export const startStripWindowManager = async (onPortableChange: (portable: boolean) => void): Promise<void> => {
  const window = getCurrentWindow();
  let saved: { fullscreen: boolean; frame: WindowGeometry | null } | null = null;
  let portable = false;
  let nextStripCheck = 0;

  const readFrame = async (): Promise<WindowGeometry> => {
    const [position, size, scaleFactor] = await Promise.all([
      window.outerPosition(),
      window.outerSize(),
      window.scaleFactor(),
    ]);
    return logicalPinFrame({ position, size, scaleFactor });
  };
  const setFrame = async (frame: WindowGeometry): Promise<void> => {
    await window.setSize(new LogicalSize(frame.size.width, frame.size.height));
    await window.setPosition(new LogicalPosition(frame.position.x, frame.position.y));
  };
  const setPortable = (next: boolean): void => {
    if (portable === next) return;
    portable = next;
    document.body.toggleAttribute("data-portable", portable);
    onPortableChange(portable);
  };
  const sync = async (): Promise<void> => {
    const selected = await meowDisplayBoardSelected().catch(() => null);
    if (selected === true) {
      const fullscreen = await window.isFullscreen();
      saved ??= { fullscreen, frame: null };
      if (fullscreen) {
        await window.setFullscreen(false);
        return;
      }
      const monitor = await currentMonitor();
      if (monitor === null) return;
      const frame = await readFrame();
      saved.frame ??= frame;
      const area = logicalPinFrame({ ...monitor.workArea, scaleFactor: monitor.scaleFactor });
      const target = portableWindowFrame(area);
      // AppKit can finish a Space transition after accepting a size request.
      if (stripWindowNeedsPin(false, frame.position, frame.size, target)) await setFrame(target);
      applyFullscreenLayout(document.body, false);
      setPortable(true);
      return;
    }
    if (saved !== null) {
      if (selected === null) return;
      if (saved.frame !== null) {
        if (await window.isFullscreen()) {
          await window.setFullscreen(false);
          return;
        }
        await setFrame(saved.frame);
      }
      if (saved.fullscreen) await window.setFullscreen(true);
      setPortable(false);
      saved = null;
      nextStripCheck = performance.now() + REPIN_INTERVAL_MS;
      return;
    }
    if (performance.now() < nextStripCheck) return;
    nextStripCheck = performance.now() + REPIN_INTERVAL_MS;
    const fullscreen = await window.isFullscreen();
    applyFullscreenLayout(document.body, fullscreen);
    if (fullscreen) return;
    const strip = await findStripMonitor();
    if (strip === undefined) return;
    const [position, size] = await Promise.all([window.outerPosition(), window.outerSize()]);
    if (stripWindowNeedsPin(fullscreen, position, size, strip)) await setFrame(logicalPinFrame(strip));
  };
  // Schedule only after the native calls settle. An older strip pin must never finish after a phone resize.
  const poll = async (): Promise<void> => {
    try {
      await sync();
    } catch {
      // macOS can refuse geometry during a Space or display transition. Keep the saved frame for the next poll.
    } finally {
      setTimeout(() => void poll(), SELECTION_INTERVAL_MS);
    }
  };
  await poll();
};
