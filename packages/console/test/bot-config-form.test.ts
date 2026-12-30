import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultImageRecipe } from "../src/botConfigForm.ts";

test("capability toggles preserve an existing recipe and use a sensible Orca default", () => {
  assert.equal(
    defaultImageRecipe({ adapter: "orca", image: { recipe: "custom-orca" } }),
    "custom-orca",
  );
  assert.equal(defaultImageRecipe({ adapter: "orca" }), "orca-runtime");
  assert.equal(defaultImageRecipe({ adapter: "docker" }), "example-runtime");
});
