import { z } from "zod";
import type { Deps } from "./app.ts";
import { lookWriterModel } from "./agents/look-writer.ts";
import { siteOffersWebSearch } from "./agents/tools/web/engine.ts";
import { WEB_ENGINE_DEFAULTS, type SiteModel } from "./config.ts";
import { editOf } from "./images/settings.ts";
import { memoryModel } from "./memory/call.ts";
import { siteAudio } from "./models/resolve.ts";
import { hostTerms, modelRecipients, pictureVendor, vendorTerms, type Terms } from "./recipient-terms.ts";
import { modelLab } from "./providers/hints.ts";
import { processors } from "./site-takeovers.ts";
import { onShelf } from "./site-models.ts";

const recipient = z.object({
  company: z.string(),
  country: z.string().nullable(),
  purposes: z.array(z.string()),
  trainsOnApiContent: z.enum(["yes", "no", "unknown"]),
  termsUrl: z.url().nullable(),
});
export const noticeSchema = z.object({ recipients: z.array(recipient) });

/** Only site choices. A withdrawn model can still answer for an existing Agent or tidy an owner's memory.
 * Read just the distinct ids, never the owners, conversations or provider settings. */
export async function siteRecipients({ config, db, pictures, webEngine, apns }: Deps) {
  const models = config.siteModels.filter((m) => m.onlyFor === undefined);
  const memory = memoryModel(config);
  const look = lookWriterModel(config);
  const rows = new Map<string, z.infer<typeof recipient>>();
  function add(v: Terms, purpose: string) {
    let row = rows.get(v.company);
    if (!row) {
      row = {
        company: v.company, country: v.country, purposes: [],
        // An opt-out exists, but the site cannot read the vendor account's setting.
        trainsOnApiContent: v.trainsOnApiContent === "optOut" ? "unknown" : v.trainsOnApiContent,
        termsUrl: v.sources[0] ?? null,
      };
      rows.set(v.company, row);
    }
    if (!row.purposes.includes(purpose)) row.purposes.push(purpose);
  }
  function use(m: Pick<SiteModel, "baseUrl" | "model">, purpose: string) {
    for (const v of modelRecipients(m.baseUrl, m.model)) add(v, purpose);
  }

  const chat = new Set(models.filter(onShelf).map((m) => m.id));
  const tidying = new Set(memory ? [memory.id] : []);
  const withdrawn = models.filter((m) => !onShelf(m)).map((m) => m.id);
  if (withdrawn.length) {
    const used = await db.query<{ id: string }>(
      "select distinct site_model_id as id from agents where model_source = 'site' and deleted_at is null and site_model_id = any($1::text[])",
      [withdrawn],
    );
    for (const { id } of used.rows) chat.add(id);
  }
  const choices = models.filter((m) => m.tier !== "paid" && m !== memory).map((m) => m.id);
  if (choices.length) {
    const used = await db.query<{ id: string }>(
      "select distinct memory_model ->> 'id' as id from accounts where memory_model ->> 'source' = 'site' and memory_model ->> 'id' = any($1::text[])",
      [choices],
    );
    for (const { id } of used.rows) tidying.add(id);
  }
  for (const m of models) {
    for (const route of processors(models, m)) {
      if (chat.has(m.id)) {
        use(route, "聊天和起草设定");
        if (siteAudio(m) && siteAudio(route)) use(route, "听录音");
      }
      if (tidying.has(m.id)) use(route, "整理记忆和写摘要");
    }
  }
  if (look) for (const route of processors(models, look)) use(route, "描述外貌");
  if (config.judge) {
    for (const channel of config.judge.channels) use({ baseUrl: channel.url, model: config.judge.model }, "判断是否开口、核对内容");
  }
  if (config.tools.enabled && pictures) {
    const { model } = config.images;
    if (model.baseUrl) use({ baseUrl: model.baseUrl, model: model.model }, "画图");
    // The setting's word for the maker counts only where neither the address nor the catalogue says who that is.
    const vendor = model.baseUrl && modelLab(model.model) ? undefined : pictureVendor(model.vendor);
    if (vendor) add(vendor, "画图");
    const edit = editOf(config.images);
    if (pictures.edit && pictures.inputQuote && edit) {
      use(edit, "照着图片画图");
      add(vendorTerms[edit.engine === "gemini" ? "google_gemini" : "openai"]!, "照着图片画图");
    }
  }
  if (siteOffersWebSearch(config, webEngine)) {
    const { engine, baseUrl } = config.tools.web;
    if (new URL(baseUrl).hostname !== new URL(WEB_ENGINE_DEFAULTS[engine].baseUrl).hostname) add(hostTerms(baseUrl), "联网搜索");
    // Exa’s standard privacy policy includes search API queries in model training.
    add(engine === "exa_search"
      ? { company: "Exa", country: "美国", trainsOnApiContent: "yes", mayServeOthers: "unknown", sources: ["https://exa.ai/privacy-policy"] }
      : vendorTerms.deepseek!, "联网搜索");
  }
  if (apns && apns.hasKey?.() !== false) {
    add({ company: "苹果", country: "美国", trainsOnApiContent: "unknown", mayServeOthers: "unknown", sources: ["https://developer.apple.com/support/terms/apple-developer-program-license-agreement/"] }, "发送含消息内容的手机通知");
  }
  return { recipients: [...rows.values()] };
}
