import type { Config } from "./config.ts";
import { editOf } from "./images/settings.ts";
import { createJudge, JudgeError } from "./judge/client.ts";
import { ProviderCallError, type ProbeTarget, type ProviderProbe } from "./providers/probe.ts";
import type { SiteKeyPurpose, SiteKeys } from "./site-keys.ts";

/**
 * `secret.test` of the back office (docs/design/2026-12-09-admin-external-services.md): one cheap real call with the key as it would be
 * used now (`siteKey`: the back office's value, else the deployment variable), for each use the configuration makes of the name, saying
 * only works / refused / unreachable. It stores nothing and draws nothing:
 * - a chat model gateway, the picture engine (an OpenAI-compatible gateway) and the engine that takes pictures (Gemini's or OpenAI's
 *   API): the provider probe people's own providers are tested with (providers/probe.ts `test`: one authenticated `GET …/models`,
 *   through the guard) — a listing, nothing generated;
 * - the judgement model: it has no listing — its address is the one endpoint — so one smallest question is asked (a few tokens);
 * - web search: DeepSeek's key is tested by its model listing (`GET {baseUrl}/models`, free); Exa has no call that costs nothing, so
 *   it answers `cannot_test` rather than pay for a search.
 * Nothing an upstream says is kept or returned: an outcome is one of five words. Nothing here logs.
 */

/** `not_set`: there is no key to test. `cannot_test`: the service has no call that proves a key without spending. */
export type KeyTestOutcome = "works" | "refused" | "unreachable" | "not_set" | "cannot_test";

export interface KeyCheck {
  purpose: SiteKeyPurpose;
  outcome: KeyTestOutcome;
}

/** Tests the key under `name` for every use the configuration makes of it (none: an empty list). Never throws. */
export type SiteKeyTester = (name: string) => Promise<KeyCheck[]>;

/** The whole test ends within this long, whatever the upstreams do: the command holds its transaction meanwhile. */
export const KEY_TEST_DEADLINE_MS = 20_000;

/** The outcome of several calls for one use (a variable shared by models at two gateways): the worst of them. */
const worst = (outcomes: KeyTestOutcome[]): KeyTestOutcome =>
  (["refused", "unreachable", "cannot_test", "works"] as const).find((o) => outcomes.includes(o)) ?? "cannot_test";

export function createSiteKeyTester(deps: {
  config: Pick<Config, "siteModels" | "judge" | "images" | "tools">;
  keys: Pick<SiteKeys, "siteKey" | "uses">;
  probe: Pick<ProviderProbe, "test">;
  /** Tests only (app.ts `BuildOptions.allowInsecureLocal`): the judgement model may be a local stub. */
  allowInsecureLocal?: boolean;
  deadlineMs?: number;
}): SiteKeyTester {
  const { config } = deps;

  /** The provider probe's answer in the test's words. */
  const probed = async (target: ProbeTarget): Promise<KeyTestOutcome> => {
    try {
      await deps.probe.test(target);
      return "works";
    } catch (err) {
      return err instanceof ProviderCallError && err.code === "provider_rejected" ? "refused" : "unreachable";
    }
  };

  const check = async (purpose: SiteKeyPurpose, name: string, apiKey: string): Promise<KeyTestOutcome> => {
    switch (purpose) {
      case "chat_models": {
        // Each gateway that is called with this key, once (several models of one account share an address).
        const gateways = new Map(config.siteModels.filter((m) => m.apiKeyEnv === name).map((m) => [`${m.protocol} ${m.baseUrl}`, m]));
        return worst(await Promise.all([...gateways.values()].map((m) => probed({ protocol: m.protocol, baseUrl: m.baseUrl, apiKey }))));
      }
      case "judge": {
        const channels = (config.judge?.channels ?? []).filter((c) => c.apiKeyEnv === name);
        return worst(
          await Promise.all(
            channels.map(async (channel): Promise<KeyTestOutcome> => {
              // One channel alone, with this key: no fallback answers in its place.
              const judge = createJudge({ ...config.judge!, channels: [channel] }, { ...(deps.allowInsecureLocal === true ? { allowInsecureLocal: true } : {}), keys: { siteKey: () => apiKey } });
              try {
                await judge.ask("ok", [{ key: "test", type: "noul", instructions: "Is this text the word ok?" }]);
                return "works";
              } catch (err) {
                return err instanceof JudgeError && err.reason === "auth" ? "refused" : "unreachable";
              }
            }),
          ),
        );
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
    }
  };

  return async (name) => {
    const uses = deps.keys.uses().filter((u) => u.name === name);
    const apiKey = deps.keys.siteKey(name)?.trim() ?? "";
    if (apiKey === "") return uses.map((u) => ({ purpose: u.purpose, outcome: "not_set" as const }));
    const late = new Promise<"late">((resolve) => setTimeout(() => resolve("late"), deps.deadlineMs ?? KEY_TEST_DEADLINE_MS).unref());
    return Promise.all(
      uses.map(async (u): Promise<KeyCheck> => {
        const outcome = await Promise.race([check(u.purpose, name, apiKey).catch((): KeyTestOutcome => "unreachable"), late]);
        return { purpose: u.purpose, outcome: outcome === "late" ? "unreachable" : outcome };
      }),
    );
  };
}
