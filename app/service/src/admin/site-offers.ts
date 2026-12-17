import type { Config, SiteJobs, SiteModel } from "../config.ts";
import { modelRecipients } from "../recipient-terms.ts";
import { processors } from "../site-takeovers.ts";
import { onShelf } from "../site-models.ts";
import { pinnedJobs } from "../site-store.ts";
import { refusalMessage } from "./copy.ts";
import { CommandRefused } from "./registry.ts";

/** `blocked`: not for everybody. `job`: not for Haiyo's own jobs either, which nobody chooses for themselves. */
type Decision = { blocked: boolean; job: boolean; company: string; line: string } | null;

function decision(baseUrl: string, model: string): Decision {
  const recipients = modelRecipients(baseUrl, model);
  const internal = recipients.find((v) => v.mayServeOthers === "no");
  if (internal) return { blocked: true, job: true, company: internal.company, line: refusalMessage("vendor_internal_only", { company: internal.company })! };
  // (The owner's decision, 2026-12-18: such a model may be offered, marked where people choose it; never for the jobs.)
  const trains = recipients.find((v) => v.trainsOnApiContent === "yes");
  if (trains) return { blocked: false, job: true, company: trains.company, line: `${trains.company} 可能用聊天内容训练模型，大家选的时候会看到这句提醒。它不能用来整理记忆和描述外貌。` };
  const open = (line: string) => ({ blocked: false, job: false, company: "", line });
  if (recipients.some((v) => v.trainsOnApiContent === "unknown")) {
    return open("没查到这家会不会用这些内容训练模型，给大家用之前请自己确认。");
  }
  if (recipients.some((v) => v.trainsOnApiContent === "optOut")) {
    return open("这家服务商允许退出模型训练，给大家用之前请确认已经关闭这项设置。");
  }
  if (recipients.some((v) => v.mayServeOthers === "unknown")) {
    return open("没查到这家是否允许把服务提供给别人，给大家用之前请自己确认。");
  }
  return null;
}

export function offerNotice(baseUrl: string, model: string) {
  const result = decision(baseUrl, model);
  return result && { blocked: result.blocked, job: result.job, line: result.line };
}

type Publication = { list: readonly SiteModel[]; jobs: SiteJobs };

/** Check new uses before any mail or version is written, including a restore and a second
 * model of a company already notified. Renaming a live model or pinning today's job is harmless. */
export function checkNewOffers(config: Config, before: Publication, after: Publication): void {
  const previous = pinnedJobs(before.jobs, config);
  for (const m of after.list) {
    const old = before.list.find(o => o.id === m.id);
    // (Its own route was agreed to when it was offered: going back to it after a replacement is no new offer.)
    const prior = old ? [old, ...processors(before.list, old)] : [];
    for (const route of processors(after.list, m)) {
      const same = prior.some(o => o.id === route.id && o.baseUrl === route.baseUrl && o.model === route.model);
      const newOffer = (onShelf(m) && (!old || !onShelf({ ...old, instead: undefined }))) || (!same && !m.onlyFor && (onShelf(m) || route !== m || old?.instead));
      const newJob = (["memory", "look"] as const).some(job => after.jobs[job] === m.id && (!same || previous[job] !== m.id));
      if (!newOffer && !newJob) continue;
      const result = decision(route.baseUrl, route.model);
      if (result?.blocked) throw new CommandRefused(400, "vendor_internal_only", { company: result.company });
      if (result?.job && newJob) throw new CommandRefused(400, "vendor_trains", { company: result.company });
    }
  }
}
