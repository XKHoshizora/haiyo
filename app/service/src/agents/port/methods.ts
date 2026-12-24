// Compose the groups of methods that share a single DbAgentPort instance.
import type { DbAgentPort } from "../port-impl.ts";
import { errandsMethods } from "./errands.ts";
import { queueMethods } from "./queue.ts";
import { beginMethods } from "./begin.ts";
import { externalMethods } from "./external.ts";
import { errandPlansMethods } from "./errand-plans.ts";
import { errandPostsMethods } from "./errand-posts.ts";
import { picturesMethods } from "./pictures.ts";
import { toolsMethods } from "./tools.ts";
import { postingMethods } from "./posting.ts";
import { settlementMethods } from "./settlement.ts";

// The methods run on the original port. Give them the types of the private state and helpers they
// use without exposing those members to callers or copying any state to a second object.
export const methods = {
  ...errandsMethods,
  ...queueMethods,
  ...beginMethods,
  ...externalMethods,
  ...errandPlansMethods,
  ...errandPostsMethods,
  ...picturesMethods,
  ...toolsMethods,
  ...postingMethods,
  ...settlementMethods,
};
export type PortMethods = typeof methods;
export interface PortContext {
  readonly deps: DbAgentPort["deps"];
  readonly flags: DbAgentPort["flags"];
  readonly checks: DbAgentPort["checks"];
  readonly judgedQuestions: DbAgentPort["judgedQuestions"];
  readonly heldGists: DbAgentPort["heldGists"];
  readonly windows: DbAgentPort["windows"];
  wakeWorker: DbAgentPort["wakeWorker"];
  siteSource: DbAgentPort["siteSource"];
  readonly siteModel: DbAgentPort["siteModel"];
  ledger: DbAgentPort["ledger"];
  now: DbAgentPort["now"];
  toolsOn: DbAgentPort["toolsOn"];
  flagsOf: DbAgentPort["flagsOf"];
  announce: DbAgentPort["announce"];
  interruptRuns: DbAgentPort["interruptRuns"];
  shouldStop: DbAgentPort["shouldStop"];
  endQueuedSocial: PortMethods["endQueuedSocial"];
  endClampedQueued: PortMethods["endClampedQueued"];
  lockRun: DbAgentPort["lockRun"];
  errandOf: PortMethods["errandOf"];
  lockThread: PortMethods["lockThread"];
  sameErrand: PortMethods["sameErrand"];
  errandAdmits: PortMethods["errandAdmits"];
  dbClock: PortMethods["dbClock"];
  fuseAtAdmission: PortMethods["fuseAtAdmission"];
  afterErrand: PortMethods["afterErrand"];
  halted: PortMethods["halted"];
  tooLate: PortMethods["tooLate"];
  heldBack: PortMethods["heldBack"];
  beginOnce: PortMethods["beginOnce"];
  tidy: PortMethods["tidy"];
  askPointed: PortMethods["askPointed"];
  planIn: DbAgentPort["planIn"];
  afterPlan: PortMethods["afterPlan"];
  askerHook: PortMethods["askerHook"];
  friendEnded: DbAgentPort["friendEnded"];
  admissionChecks: PortMethods["admissionChecks"];
  admissionRefused: PortMethods["admissionRefused"];
  deliverNotices: PortMethods["deliverNotices"];
  stepSnapshot: DbAgentPort["stepSnapshot"];
  pagedReportPlan: PortMethods["pagedReportPlan"];
  reportLoaded: PortMethods["reportLoaded"];
  pagedEndReportPlan: PortMethods["pagedEndReportPlan"];
  endReportLoaded: PortMethods["endReportLoaded"];
  postReportIn: PortMethods["postReportIn"];
  checkedQuestion: PortMethods["checkedQuestion"];
  questionOnce: PortMethods["questionOnce"];
  postReport: PortMethods["postReport"];
  postOpening: PortMethods["postOpening"];
  postExtension: PortMethods["postExtension"];
  settlePicture: PortMethods["settlePicture"];
  holdSearch: PortMethods["holdSearch"];
  activity: PortMethods["activity"];
  pictureWithheld: PortMethods["pictureWithheld"];
  posting: PortMethods["posting"];
  routedPost: PortMethods["routedPost"];
  friendChecks: PortMethods["friendChecks"];
  friendWithheld: PortMethods["friendWithheld"];
  threadTurns: PortMethods["threadTurns"];
  stepChecks: PortMethods["stepChecks"];
  actOnTold: PortMethods["actOnTold"];
  beforeCard: PortMethods["beforeCard"];
  afterAnswer: PortMethods["afterAnswer"];
  retireFiles: PortMethods["retireFiles"];
  afterRecorded: PortMethods["afterRecorded"];
  record: PortMethods["record"];
  endHere: PortMethods["endHere"];
  afterEndedHere: PortMethods["afterEndedHere"];
  endExternalRun: PortMethods["endExternalRun"];
  recordIn: PortMethods["recordIn"];
  releaseRun: PortMethods["releaseRun"];
  consumeIdle: PortMethods["consumeIdle"];
}
