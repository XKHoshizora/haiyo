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
  [/^(?:ernie-|wenxin)/, "wenxin"],
  [/^spark(?![a-z])/, "spark"],
  [/^yi-/, "yi"],
  [/^step-/, "stepfun"],
  [/^baichuan/, "baichuan"],
  [/^(?:nova|titan)-/, "aws"],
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

/** A service before the company that runs it: Google Vertex AI has its own mark, as do Azure AI and Workers AI. */
const COMPANIES = [
  [/^silicon\s*flow|^硅基流动/, "siliconcloud"],
  [/^(?:baidu\s*)?qianfan|^(?:百度)?(?:千帆|文心)/, "wenxin"],
  [/^iflytek\s*spark|^(?:讯飞)?星火/, "spark"],
  [/^01\.ai|^零一万物/, "yi"],
  [/^阶跃星辰/, "stepfun"],
  [/^(?:阿里云?\s*)?(?:百炼|千问|通义)|^(?:alibaba\s*cloud\s*)?(?:bailian|model\s*studio)|^(?:qianwen|tongyi|dashscope)/, "qwen"],
  [/^百川/, "baichuan"],
  [/^azure\s*ai/, "azureai"],
  [/^(?:google\s*)?vertex\s*ai/, "vertexai"],
  [/^(?:amazon|aws)\s*bedrock/, "bedrock"],
  [/^amazon\s*web\s*services/, "aws"],
  [/^(?:cloudflare\s*)?workers\s*ai/, "workersai"],
  [/^lm\s*studio/, "lmstudio"],
  [/^anthropic/, "claude"],
  [/^google/, "gemini"],
  [/^x\.?ai(?![a-z])/, "grok"],
];

/**
 * What begins a provider's name (a leading 我的 aside): a service or company, a brand itself, else a model name as before.
 * Keep the short names Yi and Spark out of other words here too: the list of brands would take "Sparkle" even though
 * the rule for a model quite rightly leaves it alone.
 */
export function providerBrandOf(name) {
  const bare = bareProviderName(name);
  if (bare.length === 0 || bare.length > 300) return null;
  const lower = bare.toLowerCase();
  if (/^(?:spark|yi)[a-z]/.test(lower)) return null;
  return COMPANIES.find(([pattern]) => pattern.test(lower))?.[1] ?? BRANDS.find((brand) => lower.startsWith(brand)) ?? brandOf(bare);
}

/**
 * The official addresses of the brands that have a mark (a provider's interface at one of them is that brand's own service; a host or any
 * of its subdomains). The more specific host comes first (Cloudflare's AI gateway before Cloudflare itself).
 */
export const BRAND_HOSTS = Object.freeze([
  ["api.openai.com", "openai"],
  ["api.anthropic.com", "claude"],
  ["generativelanguage.googleapis.com", "gemini"],
  ["api.deepseek.com", "deepseek"],
  ["dashscope.aliyuncs.com", "qwen"],
  ["dashscope-intl.aliyuncs.com", "qwen"],
  // Alibaba's model service by its other doors: a workspace's own address (ws-….<region>.maas.aliyuncs.com) and the
  // 千问 AI platform. All of them are the 千问 service, whose mark is Qwen's.
  ["maas.aliyuncs.com", "qwen"],
  ["qianwenai.com", "qwen"],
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
  ["openrouter.ai", "openrouter"],
  ["siliconflow.cn", "siliconcloud"],
  ["siliconflow.com", "siliconcloud"],
  ["groq.com", "groq"],
  ["together.ai", "together"],
  ["together.xyz", "together"],
  ["fireworks.ai", "fireworks"],
  ["qianfan.baidubce.com", "wenxin"],
  ["aip.baidubce.com", "wenxin"],
  ["xf-yun.com", "spark"],
  ["xfyun.cn", "spark"],
  ["lingyiwanwu.com", "yi"],
  ["stepfun.com", "stepfun"],
  ["baichuan-ai.com", "baichuan"],
  ["openai.azure.com", "azure"],
  ["services.ai.azure.com", "azureai"],
  ["aiplatform.googleapis.com", "vertexai"],
  ["amazonaws.com", "aws"],
  ["nvidia.com", "nvidia"],
  ["gateway.ai.cloudflare.com", "workersai"],
  ["cloudflare.com", "cloudflare"],
  ["ollama.com", "ollama"],
  ["lmstudio.ai", "lmstudio"],
]);

/** The brand whose official address `url` is (`BRAND_HOSTS`), or null. */
export function brandOfAddress(url) {
  let address;
  try {
    address = new URL(url);
  } catch {
    return null;
  }
  const host = address.hostname.toLowerCase();
  // These three need more than a fixed suffix. Azure names the deployment, Bedrock its region, and on the shared
  // Cloudflare API only an account's /ai path is Workers AI. Read the path separately: a query can name any service.
  if (host.endsWith(".inference.ai.azure.com")) return "azureai";
  if (/(?:^|\.)bedrock-runtime\.[^.]+\.amazonaws\.com$/.test(host)) return "bedrock";
  if (host === "api.cloudflare.com" && /^\/client\/v4\/accounts\/[^/]+\/ai(?:\/|$)/.test(address.pathname)) return "workersai";
  return BRAND_HOSTS.find(([official]) => host === official || host.endsWith(`.${official}`))?.[1] ?? null;
}

/**
 * One logo on the providers page and in the picker's rail. The main address speaks first, then each interface's in
 * the order given (an older answer has none), then the provider's name. Never look at the models: a service can offer
 * several makers' models, each still named by its own mark in its row.
 */
export function brandOfProvider(provider) {
  const main = brandOfAddress(provider.baseUrl);
  if (main) return main;
  for (const endpoint of provider.endpoints ?? []) {
    const brand = brandOfAddress(endpoint.baseUrl);
    if (brand) return brand;
  }
  return providerBrandOf(provider.name);
}
