import { describe, expect, it } from "vitest";
import { priceUnknownLine, tierOptions } from "../src/kit/copy.js";

describe("a model whose official price is not known", () => {
  const now = Date.parse("2026-12-17T05:00:00.000Z");
  const at = (minutes) => new Date(now + minutes * 60_000).toISOString();

  it("offers nothing on the first read, then exactly the tiers the price permits", () => {
    expect(tierOptions({ known: false }, null)).toEqual([]);
    for (const price of [null, "0"]) expect(tierOptions({ known: true }, price)).toEqual([{ value: "none", label: "不花点数" }]);
    expect(tierOptions({ known: true }, "1").map((o) => o.value)).toEqual(["free", "paid"]);
  });

  it("says when to come back only while the catalogue has no prices yet", () => {
    expect(priceUnknownLine({ known: false, nextAt: at(5) }, now)).toBe("官方价格还没查到，约 5 分钟后再查，查到就能给大家用");
    expect(priceUnknownLine({ known: false, nextAt: at(-70) }, now)).toBe("官方价格刚更新过，刷新页面再看");
    expect(priceUnknownLine({ known: false, nextAt: null }, now)).toBe("官方价格还没查到，查到就能给大家用");
    expect(priceUnknownLine({ known: true, nextAt: at(5) }, now)).toBe("查不到这个模型的官方价格，只能选「不花点数」");
  });
});
