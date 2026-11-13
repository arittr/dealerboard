type CssRule = {
  selectors: string[];
  declarations: Record<string, string>;
};

const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//gu, "");

/** Index of the `}` that closes the block opened at `open`, accounting for nesting. */
const closingBrace = (css: string, open: number): number => {
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    const char = css[index];
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  throw new Error("unbalanced braces in stylesheet");
};

const declarationsIn = (body: string): Record<string, string> => {
  const declarations: Record<string, string> = {};
  for (const piece of body.split(";")) {
    const colon = piece.indexOf(":");
    if (colon === -1) {
      continue;
    }
    const property = piece.slice(0, colon).trim();
    const value = piece.slice(colon + 1).trim();
    if (property === "" || value === "") {
      continue;
    }
    declarations[property] = value.replace(/\s+/gu, " ");
  }
  return declarations;
};

/** Emits every declaration block in source order, descending into at-rules such as `@media`. */
const walkRules = (css: string, emit: (rule: CssRule) => void): void => {
  let index = 0;
  for (;;) {
    const open = css.indexOf("{", index);
    if (open === -1) {
      return;
    }
    const prelude = css.slice(index, open).trim();
    const close = closingBrace(css, open);
    const body = css.slice(open + 1, close);
    if (prelude.startsWith("@")) {
      walkRules(body, emit);
    } else {
      emit({
        selectors: prelude.split(",").map((selector) => selector.replace(/\s+/gu, " ").trim()),
        declarations: declarationsIn(body),
      });
    }
    index = close + 1;
  }
};

/** A selector applies to `selector` when it *is* it or adds ancestor context to it. */
const selects = (candidate: string, selector: string): boolean =>
  candidate === selector || candidate.endsWith(` ${selector}`);

/**
 * The declarations a selector actually receives from `css`, with later rules overriding earlier ones and
 * ancestor context (`body[data-portable] #rail`) counting as an override.
 *
 * The app's tests run against a layout-free fake DOM, so a stylesheet rule that only manifests in a
 * browser's cascade can be verified through the cascade itself and nothing more; the browser layout
 * pass in `test/fixtures/quota/browser-check.mjs` covers the rendering side.
 */
export const effectiveDeclarations = (css: string, selector: string): Record<string, string> => {
  const declarations: Record<string, string> = {};
  walkRules(stripComments(css), (rule) => {
    if (rule.selectors.some((candidate) => selects(candidate, selector))) {
      Object.assign(declarations, rule.declarations);
    }
  });
  return declarations;
};
