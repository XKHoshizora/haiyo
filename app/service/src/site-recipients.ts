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

/** What a company receives people's words for. The privacy page says each in its reader's language (app/shared/recipient-words.json). */
export const PURPOSES = {
  chat: "聊天和起草设定",
  hear: "听录音",
  memory: "整理记忆和写摘要",
  look: "描述外貌",
  judge: "判断在对谁说、要不要开口、什么值得记，核对要发出的话",
  draw: "画图",
  redraw: "照着图片画图",
  search: "联网搜索",
  push: "发送含消息内容的手机通知",
  browserPush: "转送浏览器通知（内容加密，对方读不到）",
  mail: "发送账号邮件",
} as const;
type Purpose = (typeof PURPOSES)[keyof typeof PURPOSES];

const APPLE: Terms = { company: "苹果", country: "美国", trainsOnApiContent: "unknown", mayServeOthers: "unknown", sources: ["https://developer.apple.com/support/terms/apple-developer-program-license-agreement/"] };
/** Who carries what is sent to a browser: its maker's push service (push/web.ts `pushAddress`). What they are given is locked, so there is nothing to
 * train on. (Of Mozilla's and Microsoft's no page was found that says what these services keep.) */
const BROWSER_MAKERS: Terms[] = [
  { company: "Google", country: "美国", trainsOnApiContent: "no", mayServeOthers: "unknown", sources: ["https://firebase.google.com/support/privacy"] },
  { company: "Mozilla", country: "美国", trainsOnApiContent: "no", mayServeOthers: "unknown", sources: [] },
  { company: "微软", country: "美国", trainsOnApiContent: "no", mayServeOthers: "unknown", sources: [] },
  { ...APPLE, trainsOnApiContent: "no" },
];

/** An Agent `a` that somebody besides its owner talks where it is: a group, or a chat with someone else or their Agent. */
const HEARS_OTHERS = `exists (
  select 1 from memberships am join memberships o on o.conversation_id = am.conversation_id and o.left_seq is null
    join principals op on op.id = o.principal_id join principals ap on ap.id = a.principal_id
   where am.principal_id = a.principal_id and am.left_seq is null and coalesce(op.owner_id, op.id) <> ap.owner_id)`;

/** Only site choices. A withdrawn model can still answer for an existing Agent or tidy an owner's memory. One offered to the operator
 * alone is on the list once other people's words reach it: an Agent of the operator's on it is where they talk, or it tidies the
 * operator's memory, which holds what others said in groups.
 * Read just the distinct ids, never the owners, conversations or provider settings. */
export async function siteRecipients({ config, db, pictures, webEngine, apns, webPush }: Deps) {
  const models = config.siteModels;
  const memory = memoryModel(config);
  const look = lookWriterModel(config);
  const rows = new Map<string, z.infer<typeof recipient>>();
  function add(v: Terms, purpose: Purpose) {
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
  function use(m: Pick<SiteModel, "baseUrl" | "model">, purpose: Purpose) {
    for (const v of modelRecipients(m.baseUrl, m.model)) add(v, purpose);
  }

  const chat = new Set(models.filter(onShelf).map((m) => m.id));
  const tidying = new Set(memory ? [memory.id] : []);
  const withdrawn = models.filter((m) => !onShelf(m)).map((m) => m.id);
  const operators = models.filter((m) => m.onlyFor !== undefined).map((m) => m.id);
  if (withdrawn.length) {
    const used = await db.query<{ id: string }>(
      `select distinct a.site_model_id as id from agents a
        where a.model_source = 'site' and a.deleted_at is null and a.site_model_id = any($1::text[])
          and (a.site_model_id <> all($2::text[]) or ${HEARS_OTHERS})`,
      [withdrawn, operators],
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
        use(route, PURPOSES.chat);
        if (siteAudio(m) && siteAudio(route)) use(route, PURPOSES.hear);
      }
      if (tidying.has(m.id)) use(route, PURPOSES.memory);
    }
  }
  if (look) for (const route of processors(models, look)) use(route, PURPOSES.look);
  if (config.judge) {
    for (const channel of config.judge.channels) use({ baseUrl: channel.url, model: channel.model ?? config.judge.model }, PURPOSES.judge);
  }
  if (config.tools.enabled && pictures) {
    const { model } = config.images;
    if (model.baseUrl) use({ baseUrl: model.baseUrl, model: model.model }, PURPOSES.draw);
    // The setting's word for the maker counts only where neither the address nor the catalogue says who that is.
    const vendor = model.baseUrl && modelLab(model.model) ? undefined : pictureVendor(model.vendor);
    if (vendor) add(vendor, PURPOSES.draw);
    const edit = editOf(config.images);
    if (pictures.edit && pictures.inputQuote && edit) {
      use(edit, PURPOSES.redraw);
      add(vendorTerms[edit.engine === "gemini" ? "google_gemini" : "openai"]!, PURPOSES.redraw);
    }
  }
  if (siteOffersWebSearch(config, webEngine)) {
    const { engine, baseUrl } = config.tools.web;
    if (new URL(baseUrl).hostname !== new URL(WEB_ENGINE_DEFAULTS[engine].baseUrl).hostname) add(hostTerms(baseUrl), PURPOSES.search);
    // Exa’s standard privacy policy includes search API queries in model training.
    add(engine === "exa_search"
      ? { company: "Exa", country: "美国", trainsOnApiContent: "yes", mayServeOthers: "unknown", sources: ["https://exa.ai/privacy-policy"] }
      : vendorTerms.deepseek!, PURPOSES.search);
  }
  if (apns && apns.hasKey?.() !== false) add(APPLE, PURPOSES.push);
  if (webPush) for (const maker of BROWSER_MAKERS) add(maker, PURPOSES.browserPush);
  // Not read: Resend's terms on the use of what it sends, nor where it keeps them (the row says so).
  if (config.mailMode === "resend") add({ company: "Resend", country: null, trainsOnApiContent: "unknown", mayServeOthers: "unknown", sources: [] }, PURPOSES.mail);
  return { recipients: [...rows.values()] };
}
