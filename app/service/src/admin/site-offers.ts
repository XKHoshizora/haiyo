import type { Config, SiteJobs, SiteModel } from "../config.ts";
import { modelRecipients } from "../recipient-terms.ts";
import { onShelf } from "../site-models.ts";
import { pinnedJobs } from "../site-store.ts";
import { refusalMessage } from "./copy.ts";
import { CommandRefused } from "./registry.ts";

type Decision = { blocked: true; code: string; company: string } | { blocked: false; line: string } | null;

function decision(baseUrl: string, model: string): Decision {
  const recipients = modelRecipients(baseUrl, model);
  for (const v of recipients) {
    if (v.trainsOnApiContent === "yes") return { blocked: true, code: "vendor_trains", company: v.company };
    if (v.mayServeOthers === "no") return { blocked: true, code: "vendor_internal_only", company: v.company };
  }
  if (recipients.some((v) => v.trainsOnApiContent === "unknown")) {
    return { blocked: false, line: "没查到这家会不会用这些内容训练模型，给大家用之前请自己确认。" };
  }
  if (recipients.some((v) => v.trainsOnApiContent === "optOut")) {
    return { blocked: false, line: "这家服务商允许退出模型训练，给大家用之前请确认已经关闭这项设置。" };
  }
  if (recipients.some((v) => v.mayServeOthers === "unknown")) {
    return { blocked: false, line: "没查到这家是否允许把服务提供给别人，给大家用之前请自己确认。" };
  }
  return null;
}

export function offerNotice(baseUrl: string, model: string) {
  const result = decision(baseUrl, model);
  if (!result?.blocked) return result;
  return { blocked: true, line: refusalMessage(result.code, { company: result.company })! };
}

type Publication = { list: readonly SiteModel[]; jobs: SiteJobs };

/** Check new uses before any mail or version is written, including a restore and a second
 * model of a company already notified. Renaming a live model or pinning today's job is harmless. */
export function checkNewOffers(config: Config, before: Publication, after: Publication): void {
  const previous = pinnedJobs(before.jobs, config);
  for (const m of after.list) {
    const old = before.list.find((o) => o.id === m.id && o.baseUrl === m.baseUrl && o.model === m.model);
    const newOffer = onShelf(m) && (!old || !onShelf(old));
    const newJob = (["memory", "look"] as const).some((job) => after.jobs[job] === m.id && (!old || previous[job] !== m.id));
    if (!newOffer && !newJob) continue;
    const result = decision(m.baseUrl, m.model);
    if (result?.blocked) throw new CommandRefused(400, result.code, { company: result.company });
  }
}
