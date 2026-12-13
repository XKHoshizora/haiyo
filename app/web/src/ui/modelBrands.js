// Which brand a model is, by its name or id, for the mark before it wherever a model is named (src/ui/ModelBrand.jsx
// draws it; src/ui/LabLogo.jsx's labOfModel is this under its old name).

/**
 * The brands with a mark of their own (src/assets/model-brands/<brand>-color.svg, or <brand>.svg for a brand drawn in one
 * colour); tests/model-brands.test.jsx keeps the two in step.
 */
export const BRANDS = Object.freeze([
  "openai", "claude", "deepseek", "gemini", "qwen", "moonshot", "zhipu", "doubao", "minimax", "mistral", "meta", "grok", "hunyuan", "cohere", "perplexity",
  "openrouter", "siliconcloud", "groq", "together", "fireworks", "wenxin", "spark", "yi", "stepfun", "baichuan",
  "azure", "azureai", "vertexai", "bedrock", "aws", "nvidia", "cloudflare", "workersai", "ollama", "lmstudio",
]);

// [how the name starts, brand]. The name is lower-cased and anything up to its last "/" ("openai/gpt-4o",
// "models/gemini-1.5-pro") is dropped; then its start is matched by one pass over these anchored patterns, so a name is
// read in time linear in its length, and a brand appears only where the name begins with it ("my-gpt" is none).
const RULES = [
  [/^(?:gpt|chatgpt|o[134](?![a-z0-9]))/, "openai"],
  [/^claude/, "claude"],
  [/^deepseek/, "deepseek"],
  [/^(?:gemini|gemma)/, "gemini"],
  [/^(?:qwen|qwq|qvq)/, "qwen"],
  [/^(?:kimi|moonshot)/, "moonshot"],
  [/^(?:glm|zhipu)/, "zhipu"],
  [/^doubao/, "doubao"],
  [/^(?:minimax|abab)/, "minimax"],
  [/^(?:mistral|mixtral|codestral|pixtral)/, "mistral"],
  [/^(?:meta-)?llama/, "meta"],
  [/^grok/, "grok"],
  [/^(?:tencent-)?hunyuan/, "hunyuan"],
  [/^(?:command|cohere|aya(?![a-z]))/, "cohere"],
  [/^(?:sonar|pplx)/, "perplexity"],
];

/** The brand of a model's name or id (one of BRANDS), or null: then the generic mark is shown, never a guess. */
export function brandOf(nameOrId) {
  if (typeof nameOrId !== "string" || nameOrId.length === 0 || nameOrId.length > 300) return null;
  const lower = nameOrId.toLowerCase();
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  for (const [pattern, brand] of RULES) if (pattern.test(base)) return brand;
  return null;
}

/** A provider's name without a leading 我的 and the spaces or punctuation after it: what names it (its brand, its first character); the name itself when nothing is left. */
export function bareProviderName(name) {
  const text = String(name ?? "");
  return text.replace(/^我的[\s\p{P}\p{S}]*/u, "").trim() || text;
}

/** Companies whose name is not their models' (the provider's name begins with it, in any case). */
const COMPANIES = [
  [/^anthropic/, "claude"],
  [/^google/, "gemini"],
  [/^x\.?ai(?![a-z])/, "grok"],
];

/**
 * The brand a provider's name says, or null: its name (without 我的, `bareProviderName`) read as a model's name is (`brandOf`: "Claude 中转"),
 * else begun by a brand's own name ("OpenAI", "DeepSeek 官方") or a company's ("Anthropic", "Google"). Never a guess.
 */
export function providerBrandOf(name) {
  const bare = bareProviderName(name);
  if (bare.length === 0 || bare.length > 300) return null;
  const lower = bare.toLowerCase();
  return brandOf(bare) ?? BRANDS.find((brand) => lower.startsWith(brand)) ?? COMPANIES.find(([pattern]) => pattern.test(lower))?.[1] ?? null;
}

/**
 * The official addresses of the brands that have a mark (a provider's interface at one of them is that brand's own service; a host or any
 * of its subdomains). Brands of the set with no single official API address here: none.
 */
export const BRAND_HOSTS = Object.freeze([
  ["api.openai.com", "openai"],
  ["api.anthropic.com", "claude"],
  ["generativelanguage.googleapis.com", "gemini"],
  ["api.deepseek.com", "deepseek"],
  ["dashscope.aliyuncs.com", "qwen"],
  ["dashscope-intl.aliyuncs.com", "qwen"],
  ["api.moonshot.cn", "moonshot"],
  ["api.moonshot.ai", "moonshot"],
  ["open.bigmodel.cn", "zhipu"],
  ["api.z.ai", "zhipu"],
  ["ark.cn-beijing.volces.com", "doubao"],
  ["api.minimax.chat", "minimax"],
  ["api.minimaxi.com", "minimax"],
  ["api.minimax.io", "minimax"],
  ["api.mistral.ai", "mistral"],
  ["api.llama.com", "meta"],
  ["api.x.ai", "grok"],
  ["api.hunyuan.cloud.tencent.com", "hunyuan"],
  ["hunyuan.tencentcloudapi.com", "hunyuan"],
  ["api.cohere.com", "cohere"],
  ["api.cohere.ai", "cohere"],
  ["api.perplexity.ai", "perplexity"],
]);

/** The brand whose official address `url` is (`BRAND_HOSTS`), or null. */
export function brandOfAddress(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  return BRAND_HOSTS.find(([official]) => host === official || host.endsWith(`.${official}`))?.[1] ?? null;
}
