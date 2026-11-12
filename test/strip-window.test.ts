import { describe, expect, test } from "bun:test";
import { applyFullscreenLayout, logicalPinFrame, portableWindowFrame, stripWindowNeedsPin } from "../app/src/window";

const strip = { position: { x: 1280, y: 0 }, size: { width: 2560, height: 720 } };

describe("portableWindowFrame", () => {
  test("keeps the unfolded window centered on the plugged-in Corsair", () => {
    expect(portableWindowFrame(strip)).toEqual({
      position: { x: 2048, y: 0 },
      size: { width: 1024, height: 720 },
    });
  });

  test("fits a narrow display's work area without losing its negative desktop origin", () => {
    const workArea = { position: { x: -800, y: 30 }, size: { width: 800, height: 901 } };
    expect(portableWindowFrame(workArea)).toEqual({
      position: { x: -800, y: 199 },
      size: { width: 800, height: 563 },
    });
  });

  test("caps the portable window at the unfolded receiver's 2x size on a roomy desktop", () => {
    const workArea = { position: { x: 0, y: 24 }, size: { width: 2000, height: 1203 } };
    expect(portableWindowFrame(workArea)).toEqual({
      position: { x: 287, y: 124 },
      size: { width: 1426, height: 1003 },
    });
  });
});

describe("stripWindowNeedsPin", () => {
  test("never re-pins a fullscreen window even when its geometry differs", () => {
    expect(stripWindowNeedsPin(true, { x: 0, y: 0 }, { width: 1280, height: 360 }, strip)).toBe(false);
  });

  test("re-pins windowed geometry drift and leaves an exact match alone", () => {
    expect(stripWindowNeedsPin(false, { x: 0, y: 0 }, { width: 1280, height: 360 }, strip)).toBe(true);
    expect(stripWindowNeedsPin(false, strip.position, strip.size, strip)).toBe(false);
  });
});

describe("applyFullscreenLayout", () => {
  test("fullscreen sets the body flag and windowed clears it", () => {
    const body = { dataset: {} as Record<string, string | undefined> };
    applyFullscreenLayout(body, true);
    expect(body.dataset["fullscreen"]).toBe("true");
    applyFullscreenLayout(body, false);
    expect("fullscreen" in body.dataset).toBe(false);
  });

  test("an unknown state keeps the last applied layout instead of flapping", () => {
    const body = { dataset: {} as Record<string, string | undefined> };
    applyFullscreenLayout(body, null);
    expect("fullscreen" in body.dataset).toBe(false);
    applyFullscreenLayout(body, true);
    applyFullscreenLayout(body, null);
    expect(body.dataset["fullscreen"]).toBe("true");
  });
});

describe("logicalPinFrame", () => {
  test("a 1x strip monitor's physical frame is its logical frame", () => {
    const frame = logicalPinFrame({ position: { x: 1651, y: 1692 }, size: strip.size, scaleFactor: 1 });
    expect(frame).toEqual({ position: { x: 1651, y: 1692 }, size: { width: 2560, height: 720 } });
  });

  test("divides by the monitor's own scale, not the window's current display scale", () => {
    // The regression: physical values fed to setPosition/setSize are
    // interpreted against the window's current display — from a 2x main
    // display the coordinates halve and the pin never converges.
    const frame = logicalPinFrame({ position: { x: 3008, y: 0 }, size: { width: 6016, height: 3384 }, scaleFactor: 2 });
    expect(frame).toEqual({ position: { x: 1504, y: 0 }, size: { width: 3008, height: 1692 } });
  });
});
