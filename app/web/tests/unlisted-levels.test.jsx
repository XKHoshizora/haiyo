// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { unlistedLevels } from "../src/pages/ModelPicker.jsx";

// The service's rule (app/service/src/models/resolve.ts `unlistedLevels`), mirrored.
describe("unlistedLevels: the levels of a model that reasons and lists none", () => {
  it("on Chat Completions 最高 is there only when the catalogue says the model itself has it; every other interface has every level", () => {
    expect(unlistedLevels("openai_chat")).toEqual(["none", "low", "medium", "high", "xhigh"]);
    expect(unlistedLevels("openai_chat", ["low", "medium", "high"])).toEqual(["none", "low", "medium", "high", "xhigh"]);
    expect(unlistedLevels("openai_chat", ["low", "medium", "high", "xhigh", "max"])).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    expect(unlistedLevels("anthropic")).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
  });
});
