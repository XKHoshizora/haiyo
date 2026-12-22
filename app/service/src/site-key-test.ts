import type { Config } from "./config.ts";
import { editOf } from "./images/settings.ts";
import { createJudge, JudgeError } from "./judge/client.ts";
import { ProviderCallError, type ProbeTarget, type ProviderProbe } from "./providers/probe.ts";
import { apnsKeyTest } from "./push/apns.ts";
import { pushPairOf } from "./push/credential.ts";
import type { PushEnv } from "./push/devices.ts";
import { deploymentOf } from "./site-config.ts";
import type { SiteKeys, SiteKeyUse } from "./site-keys.ts";

/**
 * `secret.test` of the back office (docs/design/2026-12-09-admin-external-services.md, revision 3): one cheap real call for ONE use (a
 * slot) with the key as that use would be called now (`siteKey`: the back office's value for it, else its deployment variable), saying
 * only works / refused / unreachable. It stores nothing and draws nothing:
 * - a chat model gateway, the picture engine (an OpenAI-compatible gateway) and the engine that takes pictures (Gemini's or OpenAI's
 *   API): the provider probe people's own providers are tested with (providers/probe.ts `test`: one authenticated `GET …/models`,
 *   through the guard) — a listing, nothing generated;
 * - the judgement model: it has no listing — its address is the one endpoint — so one smallest question is asked (a few tokens);
 * - web search: DeepSeek's key is tested by its model listing (`GET {baseUrl}/models`, free); Exa has no call that costs nothing, so
 *   it answers `cannot_test` rather than pay for a search;
 * - mail: Resend's listing of the account's sending domains (`resendKeyTest`) — read, nothing sent;
 * - push (revision 5 §5): the pair signs a token, and each of Apple's two hosts is sent one request for a device that cannot exist
 *   (push/apns.ts `apnsKeyTest`) — refused, unreachable, or `not_refused`: Apple did not refuse the key, which is NOT "works" (only a
 *   push delivered with it proves that; the page's row shows Apple's last answer).
 * Nothing an upstream says is kept or returned: an outcome is one of six words. Nothing here logs.
 */

/**
 * `not_set`: there is no key to test. `cannot_test`: the service has no call that proves a key without spending. `not_refused`: push's
 * alone — Apple did not refuse the key, and no call can say more without a phone. `unpaid`: the key is known,
 * and its account is out of money.
 */
export type KeyTestOutcome = "works" | "refused" | "unreachable" | "not_set" | "cannot_test" | "not_refused" | "unpaid";

/** Tests the key of the use `slot` (one the configuration does not have: `cannot_test`). Never throws. */
export type SiteKeyTester = (slot: string) => Promise<KeyTestOutcome>;

/** The whole test ends within this long, whatever the upstreams do: the command holds its transaction meanwhile. */
export const KEY_TEST_DEADLINE_MS = 20_000;

/** The outcome of several calls for one use (a chat-model key whose models are at two gateways): the worst of them. */
const worst = (outcomes: KeyTestOutcome[]): KeyTestOutcome =>
  (["refused", "unpaid", "unreachable", "cannot_test", "works"] as const).find((o) => outcomes.includes(o)) ?? "cannot_test";

/**
 * The mail key's test (Resend): `GET /domains` beside the send endpoint `sendUrl` (https://resend.com/docs/api-reference/domains/list-domains)
 * — authenticated, free, and it sends nothing. A key that may only send (the kind a site should use) is answered 401
 * `restricted_api_key`, "This API key is restricted to only send emails" (https://resend.com/docs/api-reference/errors): Resend knows
 * that key, and sending is all the site does with it, so it `works`. Any other 400 / 401 / 403 — a key Resend does not know ("API key is
 * invalid"), one not active or suspended — is `refused`; anything else, `unreachable`. Only the error's `name` is looked at.
 */
export async function resendKeyTest(o: { sendUrl: string; apiKey: string; fetch?: typeof fetch; signal: AbortSignal }): Promise<KeyTestOutcome> {
  try {
    const res = await (o.fetch ?? fetch)(new URL("domains", o.sendUrl), { headers: { authorization: `Bearer ${o.apiKey}` }, signal: o.signal });
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      const name = await res.json().then(
        (j: unknown) => (j as { name?: unknown } | null)?.name,
        () => undefined,
      );
      return res.status === 401 && name === "restricted_api_key" ? "works" : "refused";
    }
    await res.body?.cancel().catch(() => undefined);
    return res.ok ? "works" : "unreachable";
  } catch {
    return "unreachable";
  }
}

export function createSiteKeyTester(deps: {
  config: Pick<Config, "siteModels" | "judge" | "images" | "tools">;
  keys: Pick<SiteKeys, "siteKey" | "uses">;
  probe: Pick<ProviderProbe, "test">;
  /** Tests only (app.ts `BuildOptions.allowInsecureLocal`): the judgement model may be a local stub. */
  allowInsecureLocal?: boolean;
  deadlineMs?: number;
  /** Where the mail is sent (Resend's send endpoint; a test's stand-in, app.ts `BuildOptions.mail.apiUrl`): its key's test is beside it. */
  mail: { sendUrl: string; fetch?: typeof fetch };
  /**
   * Push's (while the iOS app's Team ID and bundle id are set, config.ts `AppleConfig.app`): the token's issuer, the topic, and Apple's
   * hosts (a test's stand-in, app.ts `BuildOptions.apnsOrigins`; default Apple's).
   */
  push?: { teamId: string; topic: string; origins?: Readonly<Record<PushEnv, string>> };
}): SiteKeyTester {
  const { config } = deps;

  /** The provider probe's answer in the test's words. */
  const probed = async (target: ProbeTarget): Promise<KeyTestOutcome> => {
    try {
      await deps.probe.test(target);
      return "works";
    } catch (err) {
      const code = err instanceof ProviderCallError ? err.code : null;
      return code === "provider_rejected" ? "refused" : code === "provider_unpaid" ? "unpaid" : "unreachable";
    }
  };

  const check = async (use: SiteKeyUse, apiKey: string): Promise<KeyTestOutcome> => {
    switch (use.purpose) {
      case "chat_models": {
        // Each gateway that is called with this use's key, once: the deployment's models that name its variable (several of one account
        // share an address) — the deployment's list, as a model moved into the back office keeps its key elsewhere (src/site-config.ts).
        const gateways = new Map(deploymentOf(config).filter((m) => m.apiKeyEnv === use.variable).map((m) => [`${m.protocol} ${m.baseUrl}`, m]));
        return worst(await Promise.all([...gateways.values()].map((m) => probed({ protocol: m.protocol, baseUrl: m.baseUrl, apiKey }))));
      }
      case "judge": {
        // That one channel alone, with this key: no other channel answers in its place.
        const channel = config.judge?.channels[use.ordinal - 1];
        if (channel === undefined) return "cannot_test";
        const judge = createJudge({ ...config.judge!, channels: [channel] }, { ...(deps.allowInsecureLocal === true ? { allowInsecureLocal: true } : {}), keys: { siteKey: () => apiKey } });
        try {
          await judge.ask("ok", [{ key: "test", type: "noul", instructions: "Is this text the word ok?" }]);
          return "works";
        } catch (err) {
          const reason = err instanceof JudgeError ? err.reason : null;
          return reason === "auth" ? "refused" : reason === "unpaid" ? "unpaid" : "unreachable";
        }
      }
      case "image":
        // (`siteKeyUses` lists it only once it is named; without an address there is nothing to call yet.)
        return config.images.model.baseUrl === null ? "cannot_test" : probed({ protocol: "openai_chat", baseUrl: config.images.model.baseUrl, apiKey });
      case "image_edit": {
        const edit = editOf(config.images);
        return edit === null ? "cannot_test" : probed({ protocol: edit.engine === "gemini" ? "gemini" : "openai_chat", baseUrl: edit.baseUrl, apiKey });
      }
      case "web_search":
        return config.tools.web.engine === "deepseek_messages" ? probed({ protocol: "openai_chat", baseUrl: config.tools.web.baseUrl, apiKey }) : "cannot_test";
      case "mail":
        return resendKeyTest({ sendUrl: deps.mail.sendUrl, apiKey, ...(deps.mail.fetch ? { fetch: deps.mail.fetch } : {}), signal: AbortSignal.timeout(deps.deadlineMs ?? KEY_TEST_DEADLINE_MS) });
      case "push": {
        // The pair as the sender would read it (the value is the JSON {"keyId","p8"}: src/push/credential.ts).
        const pair = pushPairOf(apiKey);
        if (pair === null || deps.push === undefined) return "cannot_test";
        return apnsKeyTest({ ...deps.push, ...pair, timeoutMs: deps.deadlineMs ?? KEY_TEST_DEADLINE_MS });
      }
    }
  };

  return async (slot) => {
    const use = deps.keys.uses().find((u) => u.slot === slot);
    if (use === undefined) return "cannot_test";
    const apiKey = deps.keys.siteKey(slot)?.trim() ?? "";
    if (apiKey === "") return "not_set";
    const late = new Promise<"late">((resolve) => setTimeout(() => resolve("late"), deps.deadlineMs ?? KEY_TEST_DEADLINE_MS).unref());
    const outcome = await Promise.race([check(use, apiKey).catch((): KeyTestOutcome => "unreachable"), late]);
    return outcome === "late" ? "unreachable" : outcome;
  };
}
