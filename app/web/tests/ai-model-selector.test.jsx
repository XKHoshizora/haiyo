// @vitest-environment jsdom
// The page's wrapper over the owner's model selector (src/ui/AiModelSelector.jsx over src/vendor/hoshizora-design/ai-model-selector.mjs, the
// real one; tests/setup.js gives jsdom the matchMedia and the popover it lacks): one instance a host, told again only when what it shows
// changes, destroyed with its host; what the page says of its button put on the component's own button; its keys and presses held back
// from outside while the page saves and while an input method composes. And the marks it is given (src/ui/brandPaths.js).
import React, { useState } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ModelSelector } from "../src/ui/AiModelSelector.jsx";
import { BRAND_PATHS, SITE_MARK, brandPath, pathOfIcon, silhouetteOf } from "../src/ui/brandPaths.js";
import { messageCircleData } from "../src/icons.js";
import { BRANDS, BRAND_HOSTS, bareProviderName, brandOfAddress, providerBrandOf } from "../src/ui/modelBrands.js";
import { pickerPanel, pickerRows, pickerSearch, rowName, typeInPicker } from "./model-select-helpers.js";

afterEach(cleanup);

const OPTIONS = {
  providers: [{ id: "a", name: "甲家" }, { id: "b", name: "乙家" }],
  models: [
    { id: "a1", provider: "a", name: "甲一" },
    { id: "b1", provider: "b", name: "乙一" },
  ],
  value: "a1",
  levels: [],
  variant: "plain",
  labels: { models: "模型", search: "搜索模型", placeholder: "请选择" },
};
const trigger = () => document.querySelector(".model-select .ams-trigger");

describe("the wrapper", () => {
  it("makes one selector on its host, puts the page's attributes and words on its button, and destroys it with the host", () => {
    const { unmount } = render(<ModelSelector options={OPTIONS} text="我的模型" trigger={{ id: "pick", "aria-label": "模型：甲一", "aria-required": "true", "aria-describedby": null }} />);
    expect(document.querySelectorAll(".model-select .ams")).toHaveLength(1);
    expect(trigger().id).toBe("pick");
    expect(trigger().getAttribute("aria-label")).toBe("模型：甲一");
    expect(trigger().getAttribute("aria-required")).toBe("true");
    expect(trigger().hasAttribute("aria-describedby")).toBe(false);
    expect(trigger().textContent).toBe("我的模型");
    unmount();
    expect(document.querySelector(".ams")).toBeNull();
  });

  it("is told again only when what it shows changes: a page drawn again for something else leaves an open menu and its search as they are", () => {
    function Host() {
      const [n, setN] = useState(0);
      const [models, setModels] = useState(OPTIONS.models);
      return (
        <>
          <button type="button" onClick={() => setN(n + 1)}>again {n}</button>
          <button type="button" onClick={() => setModels([...models, { id: "a2", provider: "a", name: "甲二" }])}>more</button>
          <ModelSelector options={{ ...OPTIONS, models }} trigger={{}} />
        </>
      );
    }
    render(<Host />);
    fireEvent.click(trigger());
    typeInPicker("甲");
    const panel = pickerPanel();
    act(() => screen.getByText(/^again/).click());
    expect(pickerPanel()).toBe(panel);
    expect(pickerSearch().value).toBe("甲");
    // A model added: told, and its open menu drawn again with it.
    act(() => screen.getByText("more").click());
    expect(pickerRows().map(rowName)).toContain("甲二");
  });

  it("while the page saves (busy) its button opens nothing by a press or ↓, yet keeps the focus; it says so", () => {
    const { rerender } = render(<ModelSelector options={OPTIONS} trigger={{}} busy />);
    trigger().focus();
    fireEvent.click(trigger());
    fireEvent.keyDown(trigger(), { key: "ArrowDown" });
    expect(pickerPanel()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(trigger().getAttribute("aria-disabled")).toBe("true");
    expect(trigger().getAttribute("aria-busy")).toBe("true");
    rerender(<ModelSelector options={OPTIONS} trigger={{}} />);
    expect(trigger().hasAttribute("aria-disabled")).toBe(false);
    fireEvent.click(trigger());
    expect(pickerPanel()).not.toBeNull();
  });

  it("the keys of an input method's composition never reach it (isComposing, and Safari's keyCode 229 after it); its callbacks are the latest given", () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(<ModelSelector options={OPTIONS} trigger={{}} onValueChange={first} />);
    rerender(<ModelSelector options={OPTIONS} trigger={{}} onValueChange={second} />);
    fireEvent.click(trigger());
    fireEvent.keyDown(pickerSearch(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(pickerSearch(), { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(pickerSearch(), { key: "Escape", keyCode: 229 });
    expect(pickerPanel()).not.toBeNull();
    expect(second).not.toHaveBeenCalled();
    fireEvent.keyDown(pickerSearch(), { key: "Enter" });
    expect(second).toHaveBeenCalledWith("a1", expect.objectContaining({ id: "a1" }), undefined);
    expect(first).not.toHaveBeenCalled();
  });
});

describe("its search field", () => {
  it("keeps its place and its words theirs, focused or not: the selector's own stylesheet changes neither its width nor its alignment on focus, and the page adds no rule of its own to it", () => {
    render(<ModelSelector options={{ providers: [{ id: "p", name: "P" }], models: [{ id: "a1", provider: "p", name: "A1" }] }} trigger={{}} />);
    fireEvent.click(trigger());
    const own = document.getElementById("ams-style").textContent;
    expect(own).not.toMatch(/\.ams-search input:focus\s*\{/);
    expect(/\.ams \.ams-search input \{([^}]*)\}/.exec(own)?.[1]).toMatch(/text-align:left/);
    const page = readFileSync(resolve(__dirname, "../src/styles.css"), "utf8");
    expect(page).not.toMatch(/\.ams-search/);
  });
});

describe("what it is told again", () => {
  it("only the options that changed: a model chosen in its open menu stays chosen when something else changes (an `update` of everything would put it back)", () => {
    const options = { models: [{ id: "a1", name: "A1", levels: [{ value: "l", label: "低" }, { value: "h", label: "高" }] }, { id: "b1", name: "B1" }], value: "b1", disabled: false };
    const { rerender } = render(<ModelSelector options={options} trigger={{}} />);
    fireEvent.click(trigger());
    // A1 has levels: chosen, the menu stays open with it checked.
    fireEvent.click([...pickerPanel().querySelectorAll('[role="option"]')].find((r) => r.textContent.includes("A1")));
    rerender(<ModelSelector options={{ ...options, labels: { placeholder: "选择" } }} trigger={{}} />);
    expect(pickerPanel().querySelector('[aria-checked="true"]').textContent).toContain("A1");
  });
});

describe("the marks it is given (one path on a 24 × 24 canvas)", () => {
  it("a brand file drawn only by paths gives its silhouette; one with anything else (hunyuan's circle) gives none; markup is never taken", () => {
    expect(Object.keys(BRAND_PATHS).sort()).toEqual(BRANDS.filter((b) => b !== "hunyuan").sort());
    // Yi's dot is an ellipse in the file. Losing it would leave a different mark on the rail from the one beside the provider.
    expect(brandPath("yi")).toContain("1.354 1.379");
    expect(brandPath("hunyuan")).toBeNull();
    expect(brandPath("toString")).toBeNull();
    expect(brandPath(null)).toBeNull();
    for (const d of Object.values(BRAND_PATHS)) expect(d).toMatch(/^[MmZzLlHhVvCcSsQqTtAa0-9eE.,\s+-]+$/);
    expect(silhouetteOf('<svg viewBox="0 0 24 24"><path d="M0 0h24v24z"/><path d="M1 1z"/></svg>')).toBe("M0 0h24v24z M1 1z");
    expect(silhouetteOf('<svg viewBox="0 0 24 24"><path d="M0 0z" transform="scale(2)"/></svg>')).toBeNull();
    expect(silhouetteOf('<svg viewBox="0 0 32 32"><path d="M0 0z"/></svg>')).toBeNull();
    expect(silhouetteOf('<svg viewBox="0 0 24 24"><path d="M0 0z"/><circle r="2"/></svg>')).toBeNull();
    expect(silhouetteOf('<svg viewBox="0 0 24 24"><path d="M0 0z&quot;/><script>"/></svg>')).toBeNull();
  });
});

describe("the site's mark and a provider's", () => {
  it("the site's is MessageCircle's own drawing, one path (an icon drawing anything but paths gives none)", () => {
    expect(messageCircleData.node.map(([tag]) => tag)).toEqual(["path"]);
    expect(SITE_MARK).toBe(messageCircleData.node[0][1].d);
    expect(pathOfIcon({ size: 24, node: [["path", { d: "M1 1z" }], ["path", { d: "M2 2z" }]] })).toBe("M1 1z M2 2z");
    expect(pathOfIcon({ size: 24, node: [["path", { d: "M1 1z" }], ["circle", { cx: "4", cy: "4", r: "2" }]] })).toBeNull();
    expect(pathOfIcon({ size: 16, node: [["path", { d: "M1 1z" }]] })).toBeNull();
    expect(pathOfIcon(undefined)).toBeNull();
  });

  it.each([
    ["OpenRouter", "openrouter"], ["SiliconFlow", "siliconcloud"], ["硅基流动", "siliconcloud"], ["Groq", "groq"],
    ["Together", "together"], ["Fireworks", "fireworks"], ["Baidu Qianfan", "wenxin"], ["百度千帆", "wenxin"], ["文心", "wenxin"],
    ["iFlytek Spark", "spark"], ["讯飞星火", "spark"], ["01.AI", "yi"], ["零一万物", "yi"], ["StepFun", "stepfun"], ["阶跃星辰", "stepfun"],
    ["Baichuan", "baichuan"], ["百川", "baichuan"], ["Azure OpenAI", "azure"], ["Azure AI", "azureai"], ["AzureAI", "azureai"],
    ["Google Vertex AI", "vertexai"], ["Vertex AI", "vertexai"], ["Amazon Bedrock", "bedrock"], ["AWS Bedrock", "bedrock"],
    ["AWS", "aws"], ["Amazon Web Services", "aws"], ["NVIDIA", "nvidia"], ["Cloudflare Workers AI", "workersai"],
    ["Workers AI", "workersai"], ["Cloudflare", "cloudflare"], ["Ollama", "ollama"], ["LM Studio", "lmstudio"],
    ["阿里云百炼", "qwen"], ["百炼", "qwen"], ["千问", "qwen"], ["通义千问", "qwen"], ["阿里千问", "qwen"], ["Bailian", "qwen"],
    ["Alibaba Cloud Model Studio", "qwen"], ["Qianwen", "qwen"], ["DashScope", "qwen"],
  ])("recognises a provider named %s with or without 我的", (name, brand) => {
    expect(providerBrandOf(name)).toBe(brand);
    expect(providerBrandOf(`我的：${name} 官方`)).toBe(brand);
  });

  it("recognises every mark by its own name without taking unrelated words for Spark or Yi", () => {
    for (const brand of BRANDS) expect(providerBrandOf(brand)).toBe(brand);
    expect(providerBrandOf("Sparkle")).toBeNull();
    expect(providerBrandOf("Yield")).toBeNull();
    expect(providerBrandOf("101.AI")).toBeNull();
    expect(providerBrandOf("01xai")).toBeNull();
  });

  it("a provider's name says its brand with a leading 我的 (and the spaces or punctuation after it) aside; nothing is guessed", () => {
    expect(bareProviderName("我的 OpenAI")).toBe("OpenAI");
    expect(bareProviderName("我的：中转站")).toBe("中转站");
    expect(bareProviderName("我的")).toBe("我的");
    expect(bareProviderName("中转站")).toBe("中转站");
    expect(providerBrandOf("我的 OpenAI")).toBe("openai");
    expect(providerBrandOf("OpenAI 官方")).toBe("openai");
    expect(providerBrandOf("我的 Claude 中转")).toBe("claude");
    expect(providerBrandOf("Anthropic")).toBe("claude");
    expect(providerBrandOf("Google AI Studio")).toBe("gemini");
    expect(providerBrandOf("xAI")).toBe("grok");
    expect(providerBrandOf("我的中转站")).toBeNull();
    expect(providerBrandOf("my-openai")).toBeNull();
    expect(providerBrandOf("")).toBeNull();
  });
});

describe("an official provider's address", () => {
  it.each([
    ["openrouter.ai", "openrouter"], ["api.siliconflow.cn", "siliconcloud"], ["siliconflow.com", "siliconcloud"],
    ["api.groq.com", "groq"], ["together.ai", "together"], ["api.together.xyz", "together"], ["api.fireworks.ai", "fireworks"],
    ["qianfan.baidubce.com", "wenxin"], ["aip.baidubce.com", "wenxin"], ["spark-api-open.xf-yun.com", "spark"], ["xfyun.cn", "spark"],
    ["api.lingyiwanwu.com", "yi"], ["api.stepfun.com", "stepfun"], ["api.baichuan-ai.com", "baichuan"],
    ["west.openai.azure.com", "azure"], ["west.services.ai.azure.com", "azureai"], ["west.inference.ai.azure.com", "azureai"],
    ["aiplatform.googleapis.com", "vertexai"], ["bedrock-runtime.us-east-1.amazonaws.com", "bedrock"], ["s3.amazonaws.com", "aws"],
    ["integrate.api.nvidia.com", "nvidia"], ["nvidia.com", "nvidia"],
    ["api.cloudflare.com/client/v4/accounts/123/ai", "workersai"], ["gateway.ai.cloudflare.com", "workersai"], ["cloudflare.com", "cloudflare"],
    ["ollama.com", "ollama"], ["lmstudio.ai", "lmstudio"],
  ])("recognises the service at %s", (address, brand) => {
    expect(brandOfAddress(`https://${address}/v1`)).toBe(brand);
  });

  it("keeps the whole host and the whole Workers AI path segment, even where two services share a domain", () => {
    expect(brandOfAddress("https://API.GROQ.COM:443/openai/v1")).toBe("groq");
    expect(brandOfAddress("https://bedrock-runtime.amazonaws.com")).toBe("aws");
    expect(brandOfAddress("https://notbedrock-runtime.eu.amazonaws.com")).toBe("aws");
    expect(brandOfAddress("https://api.cloudflare.com/client/v4/accounts/a/ai")).toBe("workersai");
    expect(brandOfAddress("https://api.cloudflare.com/client/v4/accounts/a/air")).toBe("cloudflare");
    expect(brandOfAddress("https://api.cloudflare.com/client/v4/accounts//ai")).toBe("cloudflare");
    expect(brandOfAddress("https://other.cloudflare.com/client/v4/accounts/a/ai")).toBe("cloudflare");
    expect(brandOfAddress("https://api.cloudflare.com/?path=/client/v4/accounts/a/ai")).toBe("cloudflare");
    for (const host of ["notgroq.com", "groq.com.evil.example", "bedrock-runtime.eu.amazonaws.com.evil.example", "notinference.ai.azure.com",
      "api.cloudflare.com.evil.example/client/v4/accounts/a/ai", "example.org/groq.com", "localhost:11434", "127.0.0.1:1234"]) {
      expect(brandOfAddress(`https://${host}`)).toBeNull();
    }
  });

  it("says its brand (the host or a subdomain of it), only for brands with a logo; anything else says none", () => {
    expect(brandOfAddress("https://api.anthropic.com/v1")).toBe("claude");
    expect(brandOfAddress("https://generativelanguage.googleapis.com/v1beta")).toBe("gemini");
    expect(brandOfAddress("https://api.openai.com/v1")).toBe("openai");
    expect(brandOfAddress("https://api.deepseek.com")).toBe("deepseek");
    expect(brandOfAddress("https://dashscope.aliyuncs.com/compatible-mode/v1")).toBe("qwen");
    // (Owner, 2026-12-14: a 阿里云百炼 workspace address showed only 「阿」.)
    expect(brandOfAddress("https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1")).toBe("qwen");
    expect(brandOfAddress("https://api.qianwenai.com/v1")).toBe("qwen");
    expect(brandOfAddress("https://oss-cn-beijing.aliyuncs.com/v1")).toBeNull();
    expect(brandOfAddress("https://eu.api.openai.com/v1")).toBe("openai");
    expect(brandOfAddress("https://api.openai.com.evil.example/v1")).toBeNull();
    expect(brandOfAddress("https://relay.example.com/v1")).toBeNull();
    expect(brandOfAddress("not a url")).toBeNull();
    for (const [, brand] of BRAND_HOSTS) expect(BRANDS).toContain(brand);
  });
});

describe("the vendored module", () => {
  it("is upstream's file byte for byte (the hash its README gives), and its licence ships beside it", () => {
    const dir = resolve(__dirname, "../src/vendor/hoshizora-design");
    const readme = readFileSync(resolve(dir, "README.md"), "utf8");
    for (const file of ["ai-model-selector.mjs", "licenses/Baby-UI-Apache-2.0.txt"]) {
      const hash = createHash("sha256").update(readFileSync(resolve(dir, file))).digest("hex");
      expect(readme, file).toContain(`| \`${file}\` |`);
      expect(readme, file).toContain(hash);
    }
    expect(readFileSync(resolve(dir, "ai-model-selector.mjs"), "utf8")).toContain("Apache-2.0, see licenses/Baby-UI-Apache-2.0.txt");
  });
});
