import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const consoleFavicon = readFileSync(new URL("../public/favicon.svg", import.meta.url), "utf8");
const siteFavicon = readFileSync(
  new URL("../../../site/public/favicon.svg", import.meta.url),
  "utf8",
);
const brandMark = readFileSync(
  new URL("../../../brand/charterfold-mark.svg", import.meta.url),
  "utf8",
);

test("console and site favicon copies match the Penpot-exported brand mark", () => {
  assert.equal(
    consoleFavicon,
    brandMark,
    "packages/console/public/favicon.svg must be copied unchanged from brand/charterfold-mark.svg; re-export from Penpot instead of editing it by hand",
  );
  assert.equal(
    siteFavicon,
    brandMark,
    "site/public/favicon.svg must be copied unchanged from brand/charterfold-mark.svg; re-export from Penpot instead of editing it by hand",
  );
});

test("console BrandMark renders the exported mark asset, not hand-drawn SVG", () => {
  const source = readFileSync(new URL("../src/BrandMark.tsx", import.meta.url), "utf8");
  assert.match(
    source,
    /src="\/favicon\.svg"/,
    "BrandMark must render the Penpot-exported mark at /favicon.svg instead of drawing a replacement",
  );
  assert.doesNotMatch(
    source,
    /<svg|<circle/,
    "BrandMark must not hand-draw the mark; render the Penpot-exported asset at /favicon.svg",
  );
});
