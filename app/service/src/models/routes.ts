import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { aboutPoints, formatPoints } from "../accounts/store.ts";
import { CLOUD_MCP_PATH, CLOUD_PRODUCTS } from "../agents/external/cloud/products.ts";
import { PRODUCTS } from "../agents/external/kind.ts";
import { externalOffersOf } from "../agents/external/profile.ts";
import { siteOffersWebSearch } from "../agents/tools/web/engine.ts";
import { connectorHandedOut, REASONING_LEVELS, type Config, type SiteModel } from "../config.ts";
import { pictureQuote } from "../images/pipeline.ts";
import { EDIT_DEFAULTS } from "../images/settings.ts";
import { perPrincipalLimit } from "../limits.ts";
import { OWN_KEY_NOMINAL_MICRO, othersReplyCeilingMicro } from "../metering/others.ts";
import { abilitiesOf, abilitiesView, modelHints, type Abilities } from "../providers/hints.ts";
import { modelRecipients, namesOf } from "../recipient-terms.ts";
import { requirePrincipal } from "../session.ts";
import { processors, termsOf } from "../site-takeovers.ts";
import { offeredTo } from "../site-models.ts";
import { siteNumber } from "../site-numbers.ts";
import { noticeSchema, siteRecipients } from "../site-recipients.ts";
import { providerDefaultContext, siteAudio, siteLevels, siteWindow } from "./resolve.ts";

const { reportedTools: _reportedTools, alwaysThinks: _alwaysThinks, ...siteMediaView } = abilitiesView;

const siteModelView = z.object({
  id: z.string(),
  label: z.string(),
  tier: z.enum(["free", "paid", "none"]),
  vision: z.boolean(),
  pdf: z.boolean(),
  reasoning: z.array(z.enum(REASONING_LEVELS)),
  contextTokens: z.number(),
  tools: z.boolean(),
  /** The same companies named by the public notice, never the address; absent when one of them has no name. */
  vendor: z.string().optional(),
  standInVendor: z.string().optional(),
  replacedBy: z.string().optional(),
  /** One of them may train models on what is sent (its terms, app/shared/vendor-terms.json): said where the model is chosen. */
  trains: z.literal(true).optional(),
  /**
   * For each level it runs at, about the most one reply to somebody other than the Agent's owner can cost
   * there, in points (`aboutPoints` of metering/others.ts `othersReplyCeilingMicro`): the hint under the two levels for others.
   */
  othersCeiling: z.record(z.string(), z.string()),
  ...siteMediaView,
});

const modelsResponse = z.object({
  /** The site models offered for a new choice (上架). */
  siteModels: z.array(siteModelView),
  /**
   * The site models taken off the shelf in the back office (下架), apart: never a new choice, but an Agent or the memory model that uses
   * one goes on with it — so what its editor says of it (its name, its levels, its marks) is this, never 已不可用.
   */
  offShelfModels: z.array(siteModelView),
  /** What one reply to somebody else on an owner's own provider key counts toward the owner's number for others' use (points), never charged. */
  othersOwnKeyPoints: z.string(),
  providerDefaults: z.object({ contextTokens: z.number(), maxOutputTokens: z.number() }),
  proactiveAvailable: z.boolean(),
  /** Present (true) only while the site offers web search (`TOOLS.web.enabled` and its key there): the Agent form then shows 联网搜索. */
  webSearchAvailable: z.literal(true).optional(),
  /** With it: about what one search costs, in points (`aboutPoints` of the search price, src/site-numbers.ts): the form's 每次约 n 点. */
  webSearchPoints: z.string().optional(),
  /** Pictures in chat (design 2026-12-07 §6): present (`true`) only while the site draws (`IMAGES.enabled`, one picture priced, its key there). */
  picturesAvailable: z.literal(true).optional(),
  /** With it: about what one picture costs in points, the image model's label and the vendor its description is sent to. */
  picturePoints: z.string().optional(),
  pictureModel: z.string().optional(),
  pictureVendor: z.string().optional(),
  /**
   * With it: the size every picture is asked for (`IMAGES` model `size`), in pixels — the shape the page gives a picture's waiting box
   * from its first frame. An engine may answer with another size (the page eases the box to the picture's own once it has it).
   */
  pictureSize: z.object({ width: z.number(), height: z.number() }).optional(),
  /**
   * With it, and only while the site has an engine that takes pictures (`IMAGES.edit`, `deps.pictures.edit`): who a drawing made from
   * pictures sends its description AND the chosen pictures to (that engine's vendor, images/settings.ts `EDIT_DEFAULTS`), and about
   * what each picture sent adds to the price, in points (`IMAGES.edit.inputPointsMicro`).
   */
  pictureEditVendor: z.string().optional(),
  pictureInputPoints: z.string().optional(),
  memoryCatchUp: z.object({ days: z.number(), lines: z.number() }),
  /** External Agents (wiring 2026-12-08): present (`true`) only while the site accepts new ones (`EXTERNAL.enabled`) — the entry 接入 shows by it. */
  external: z.literal(true).optional(),
  /**
   * With it (key billing D8): what the connect card may offer — each product with the billings `FORMS` lists for it and the form each is
   * given (agents/external/profile.ts `externalOffersOf`, through `formOf`), so the card and creation read ONE table; `FORMS` is the one
   * gate for opening a product (docs/design/2026-12-10-connector-several-products.md §9): every product is asked, only those it lists come.
   */
  externalOffers: z
    .array(z.object({ product: z.enum(PRODUCTS), forms: z.object({ subscription: z.enum(["full", "owner_only", "unconfined"]).optional(), key: z.enum(["full", "owner_only", "unconfined"]).optional() }) }))
    .optional(),
  /**
   * With it (review BLOCK 7): present (`true`) only while the site hands out its connector (`EXTERNAL.download` too, config.ts
   * `connectorHandedOut`) — the card offers the file; absent, it tells testers to run the connector from the code.
   */
  connectorDownload: z.literal(true).optional(),
  /**
   * With it: the assistants in a vendor's cloud that may connect by URL (`EXTERNAL.cloud`, agents/external/cloud/), and the one address
   * their owner pastes into the assistant. Absent while none is open.
   */
  externalCloud: z.object({ address: z.string(), products: z.array(z.enum(CLOUD_PRODUCTS)) }).optional(),
});

/**
 * What the catalogue says a site model takes and answers with besides what its configuration states (video
 * in; images, video and audio out): of the name it is called by when the catalogue knows that name, else of its id —
 * in both cases only when that is a catalogue model itself, never a name that merely starts with one (`modelHints`) —
 * else nothing. Never `reportedTools`, `vision`, `pdf` or its thinking levels: those are the operator's (`tools`).
 */
function siteMedia(site: SiteModel): Omit<Abilities, "reportedTools" | "alwaysThinks"> {
  const called = modelHints(site.model);
  const { reportedTools: _tools, alwaysThinks: _always, audioIn: _audio, ...media } = abilitiesOf(called.known ? called : modelHints(site.id));
  return siteAudio(site) ? { ...media, audioIn: true } : media;
}

/**
 * `GET /api/models` (README "Calling a model"): what a client's model picker reads. The site models in configuration
 * order, each with what its owner chooses by, whether its replies may be offered tools (`tools`) and what else the
 * catalogue knows it to take and answer with (`siteMedia`) — never where it is
 * called (`baseUrl`, `protocol`), by what upstream name, with which key (`apiKeyEnv`, the key) or at what price — the
 * defaults a provider model gets, the hint under the two levels for others (`othersCeiling` per site model, `othersOwnKeyPoints`), and
 * whether proactive replies can be turned on (`proactiveAvailable`: the judgement
 * model is configured), that the site offers web search (`webSearchAvailable`, only when it does) and about what a search costs (`webSearchPoints`), and how far back turning an Agent's memory on again may look (`memoryCatchUp`: `MEMORY.catchUpDays`
 * and `MEMORY.catchUpLines`, what the question under 记忆 says).
 */
/** `1536x1024` as the page reads it: `{ width: 1536, height: 1024 }`. */
const pictureSizeOf = (size: Config["images"]["model"]["size"]): { width: number; height: number } => {
  const [width, height] = size.split("x").map(Number) as [number, number];
  return { width, height };
};

export function registerModelRoutes(app: FastifyInstance): void {
  const { config } = app.deps;
  const api = app.withTypeProvider<ZodTypeProvider>();
  api.get(
    "/api/site/recipients",
    // (Open to anyone and read from two tables: a small budget of its own for each address.)
    { config: { rateLimit: { max: Math.max(1, Math.round(60 * config.rateLimitScale)), timeWindow: "1 minute" } }, schema: { params: z.object({}), querystring: z.object({}), response: { 200: noticeSchema } } },
    async () => siteRecipients(app.deps),
  );

  // A budget of its own.
  const readLimit = perPrincipalLimit(app, 120);

  api.get(
    "/api/models",
    { schema: { params: z.object({}), querystring: z.object({}), response: { 200: modelsResponse } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await readLimit(req, me.id);
      const web = siteOffersWebSearch(config, app.deps.webEngine);
      // One search's price, when a reply may search the web: what the form says a search costs.
      const searchMicro = web ? siteNumber(config, "searchPrice") : null;
      const view = (m: SiteModel) => {
        const routes = processors(config.siteModels, m);
        const main = routes[0]!;
        const called = main;
        const vendors = routes.map(r => modelRecipients(r.baseUrl, r.model));
        const [vendor, standInVendor] = vendors.map(namesOf);
        // A backup can have a larger window. Show a bound that covers either answer on the saved choice's terms.
        const ceilings = siteLevels(called).map(level => {
          const costs = routes.map(r => othersReplyCeilingMicro(config, { ...r, ...termsOf(m, r), contextTokens: siteWindow(r), tools: m.tools }, level));
          return [level, aboutPoints(costs.reduce((a, b) => a > b ? a : b))];
        });
        return {
          id: m.id, label: m.label, tier: m.tier, vision: m.vision, pdf: m.pdf, tools: m.tools,
          reasoning: called.reasoning.length === 0 ? [] : siteLevels(called),
          contextTokens: siteWindow(called),
          ...(vendor ? { vendor } : {}),
          ...(standInVendor ? { standInVendor } : {}),
          ...(main !== m ? { replacedBy: main.label } : {}),
          ...(vendors.flat().some(v => v.trainsOnApiContent === "yes") ? { trains: true as const } : {}),
          othersCeiling: Object.fromEntries(ceilings),
          ...siteMedia(m),
        };
      };
      return {
        // (A model the back office offers to no new people, or only to someone else, is no new choice for this person: listed apart.
        // Agents that use it go on: src/site-config.ts.)
        siteModels: config.siteModels.filter((m) => offeredTo(m, me.id)).map(view),
        offShelfModels: config.siteModels.filter((m) => !offeredTo(m, me.id)).map(view),
        othersOwnKeyPoints: formatPoints(OWN_KEY_NOMINAL_MICRO),
        providerDefaults: { contextTokens: providerDefaultContext(config), maxOutputTokens: config.providerDefaultMaxOutputTokens },
        proactiveAvailable: config.judge !== null,
        ...(config.externalSwitch.enabled
          ? { external: true as const, externalOffers: externalOffersOf(PRODUCTS), ...(connectorHandedOut(config.externalSwitch) ? { connectorDownload: true as const } : {}) }
          : {}),
        ...(config.externalSwitch.enabled && (config.externalSwitch.cloud ?? []).length > 0
          ? { externalCloud: { address: `${new URL(config.appOrigin).origin}${CLOUD_MCP_PATH}`, products: [...config.externalSwitch.cloud!] } }
          : {}),
        ...(web ? { webSearchAvailable: true as const, webSearchPoints: aboutPoints(searchMicro!) } : {}),
        // Pictures in chat: only while the site draws — the pipeline is built (`deps.pictures`: the switch on, one picture priced, the
        // key there). Then about what one costs, which model draws and who its description is sent to; absent otherwise.
        ...(app.deps.pictures && config.tools.enabled
          ? {
              picturesAvailable: true as const,
              picturePoints: aboutPoints(pictureQuote(app.deps.pictures).pointsMicro),
              pictureModel: config.images.model.label,
              pictureVendor: config.images.model.vendor,
              pictureSize: pictureSizeOf(config.images.model.size),
              ...(app.deps.pictures.edit !== null && app.deps.pictures.inputQuote !== null && config.images.edit.engine !== null
                ? { pictureEditVendor: EDIT_DEFAULTS[config.images.edit.engine].vendor, pictureInputPoints: aboutPoints(app.deps.pictures.inputQuote.pointsMicro) }
                : {}),
            }
          : {}),
        // How far back turning an Agent's memory on again may look (memory/catchup.ts): what its question says.
        memoryCatchUp: { days: config.memory.catchUpDays, lines: config.memory.catchUpLines },
      };
    },
  );
}
