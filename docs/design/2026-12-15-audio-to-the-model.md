# A model that can listen gets the audio · 2026-12-15

**Status · 2026-12-16.** Responses passed the listening check on a real relay with GPT-6.3 Astra. The paid site tariff check is still open.

The owner, looking at another client's model picker: it marks which models take audio; ours does not. Decided with him: do audio first (video later, hold-to-talk later).

## Today

- People can already send an audio file: it uploads (same limits as any file), plays in the chat, and the model is told only its name.
- The catalogue already knows which models listen (`audioIn`: 84 of 697) and the mark 「听语音」 exists in `ModelMarks.jsx` — hidden (`shown: false`). Nothing in the reply path reads it.
- By interface (vendors' own docs, read 2026-12-15; sources in `.work/reboot-save/agy-av-web.out.json`):

| Interface | Audio in |
|---|---|
| Gemini | yes — inline part with its mime type; many formats |
| OpenAI Responses | yes on models that listen (GPT-6.3 Astra): wav, mp3, m4a, webm, ogg; ≤ 20 min a clip |
| OpenAI Chat Completions | only audio models; wav and mp3 only |
| Anthropic Messages | no |

So "this model listens" is true only together with the interface the model is called through.

## The design — audio rides the path images already take

1. **An ability like the others.** `audio` joins vision / pdf / reasoning / tools: automatic from the catalogue unless the owner chose (the mechanism of 2026-12-14), per provider model and per site model. The picker shows 「听语音」 where it resolves to yes. What is shown and what is done come from the SAME resolved value, which includes the interface: a model the catalogue says listens, routed through an interface that cannot carry audio, resolves to no — and the mark is not shown.
2. **Given to the model when it can take it.** In `buildContext`, an audio attachment is included as bytes when: the resolved ability is yes; its format is one this interface accepts (a table per interface, from the vendors' docs); it fits the call (the existing per-call byte ceiling for attachments, and the vendor's own per-clip limit where stated); and there is room in the window. Otherwise it stays what it is today — its name — and the reason is recorded in the existing coverage record (`no_audio`, `audio_format`, `audio_size`, `budget`), which already drives the sender's "not shown to the model" line. No transcoding in this step: a format the interface does not take is not converted.
3. **Room and cost without knowing the length.** We have no way to read a clip's duration today (no ffprobe, no parser) and this step adds no dependency. Room is reserved from the file's size with a deliberately low bitrate assumption (so the estimate errs high), and the charge follows what the vendor reports for the call, as it already does for images and PDFs (hold from the estimate, settle on reported input, capped at the hold). The site's price table has one input rate; audio is charged at it.
4. **When a vendor refuses.** A model that the catalogue says listens may still refuse (a relay that strips audio, an older snapshot). A refusal that names the media makes ONE retry without the audio in the same reply (the person still gets an answer, told through the coverage line that the audio was not taken) and is remembered for that upstream / interface / model the way tool refusals are — so the next reply does not send it, and the mark goes away there. Nothing about the model is concluded from it beyond "no audio here".
5. **Who gets it.** Exactly who gets an image today: in a person's chat with an Agent, that Agent's vendor; in a group, the vendor of each Agent that replies and may see that message. The existing sentence shown where a provider is chosen ("…包括发给 Agent 的图片和文件，会发送给这个供应商") already covers files. External Agents: not in this step (they take no images either).
6. **What the model is shown of an old clip.** In history, an audio message from earlier turns is included again only while it fits the same rules and the existing "recent attachments" window for images applies; otherwise its name. Nothing invented stands in for it (today's rule for replay).

## What the person notices

- The picker shows 听语音 on models that can — for the interface they actually run on.
- Send an audio file to such an Agent: it answers about what it heard.
- Send one to an Agent that cannot: it is told a file was sent that it cannot listen to, and the sender sees the usual "not shown to the model" note.
- No new switch, no new limit of ours: the limits are the vendor's and the existing attachment limits.

## Checked on a real model before it ships

On the acceptance site, by me, with test Agents on the owner's providers: a short mp3 and an m4a (iPhone voice memo format) to GPT-6.3 Astra on the Responses interface — answered from the audio; the same file to a model on the Anthropic interface — name only, note shown; a follow-up turn after the audio (history replay) on each.

## Not in this step

Video; recording in the app (microphone permission, the iOS shell, re-review by Apple) and whether a voice note is sent as sound or as text; transcoding; reading a clip's real duration; audio OUT.

## Revised after review (Codex 6.2, REVISE, 9 items) — the first slice, and what the review corrected

The review read the installed SDK adapters and the numbers; where it contradicts the sections above, this section wins.

**First slice: a person's own chat with their Agent only.** Groups and other rooms keep today's behaviour (name only) for now: there a clip would also reach the vendor of an Agent the sender did not address, and telling the sender who receives it is its own piece of work.

1. **How each interface really carries audio** (installed adapters): Gemini — the file part goes out as inline data with its mime type, as is. Chat Completions — the adapter sends `input_audio` for wav and mp3 only. Responses — the adapter refuses audio bytes, so the gateway puts `{type:"input_audio", audio_url:"data:<mime>;base64,…"}` on the wire itself. With the same question and clip, the relay returned 200 on Chat for both mp3 and wav but the model reported no recording. On Responses it repeated the spoken words. Nested `input_audio` and `input_file` both returned 400 there. Anthropic — none.
2. **Duration is read, not guessed.** Size cannot stand in for length (a 128 kb/s minute would reserve 15k tokens or a 15-minute clip 14k, depending on the guess). A bounded read of the container gives the duration for wav (`fmt`/`data`), m4a (timescale/duration), mp3 with a Xing/VBRI header or constant bitrate, and ogg (last granule) — no dependency. A clip whose duration cannot be read this way is not sent (`audio_length`), nor one over the vendor's per-clip limit.
3. **Room and charge are two numbers.** A clip occupies fewer window tokens than it is billed (GPT-6.3 Astra: about 600 a minute in the window, 1,200 a minute billed; Gemini 1,920 a minute). Room is reserved with the window rate, the hold with the billable rate, per interface, from the duration — and every tool round that resends the clip is budgeted. Before audio is enabled on a paid SITE model, the reported usage is checked against the site's tariff on a real call.
4. **One resolved answer, on the server.** "Does this model listen here" is computed once from the actual upstream model, the interface it is called through and what was learned about it, and that single value feeds every mark (picker, provider page, Agent page) and `buildContext`. No owner switch for audio in this step. A site model's mark never comes from a display id.
5. **Refusal.** Only an explicit rejection of the audio, before anything streamed, triggers the one retry — with the file's name instead of its bytes and the tools untouched. It is remembered per upstream + interface + MODEL (not per endpoint), and not for a malformed or oversized clip. It never becomes "model refused" or "tools unusable".
6. **Only for the turn it was sent in.** The clip's bytes go with the reply to the message that carried it (and that reply's tool rounds). On later turns the model sees the file's name and its own earlier reply — nothing is resent or paid again, and nothing stands in for it.
7. **Formats.** The upload sniffer calls m4a `audio/x-m4a`: normalised to `audio/mp4` once verified. WebM is left out of this slice (the sniffer cannot tell an audio-only WebM from a video).
8. **The sender's note is true.** Coverage is written from what was actually sent — after a retry without the clip, it says the clip was not taken; the audio reasons are added to the schema and to the page; and the model is told as a fact that it received a file's name only.

## Which request goes to Responses · 2026-12-16

For an OpenAI model kept on Chat, try the first recording on the provider's saved Responses interface (`provider_endpoints`, at its effective address). Ordinary turns keep using Chat, so waiting for this model to have answered on Responses could leave a working interface unused forever. The recording itself can earn that proof. Without a Responses endpoint, use Chat as usual. Only the catalogue's own OpenAI entries take audio on Responses. Other makers kept there still get the file name.

Choose before planning the reply. If no clip fits, plan the ordinary request with the file names and keep the omission reasons. If Responses refuses the interface, the model or the audio field before any output, rebuild that same reply on the kept Chat address. A validation error can identify the field in `param` alone. Chat's own formats and limits apply, including its usual file-name retry. A bad clip alone still teaches nothing. Once the reply starts, keep its rounds together.

Remember an explicit refusal for six hours in the existing per-provider, address, interface and model audio cache. The 听语音 mark follows the remaining route. A refusal of the model itself also retires its proof there. The interface that answers earns proof. Keep the saved choice. The next question goes through it, with earlier tool calls and results rendered for that interface and no recording sent again.

One admission, one settlement. Chat gets its own tools, level, window, ratio, coverage and recorded route on fallback. The refused request produced no usage. Count the answering rounds as usual. An owner's provider costs no site points for model tokens. Only the provider can say what appears on its own invoice.

Checked on a real model before it ships, per route: a recording that states a fact found nowhere else (a neutral file name), so an answer can only come from listening; a 1-minute and a long clip for usage, hold and charge; the refusal path; the follow-up turn.

## Acceptance on real interfaces, 2026-12-16 (same clip, same question, model gpt-6.3-astra)

| Request | The vendor's own address | A reseller's relay |
|---|---|---|
| Chat Completions with `input_audio {data, format}` | 400, `messages[0]`: "Content blocks are expected to be either text or image_url type." | **200, the recording silently dropped** — the model says nothing was attached |
| Responses with `{type:"input_audio", audio_url:"data:…"}` | 200, repeats the spoken words | 200, repeats the spoken words |
| Responses with `input_audio {data, format}` | 400, missing `audio_url` | 400, same param and code, message replaced by a generic one |
| Level `none` on Chat | 400, names `reasoning_effort` and the supported values | 400, names the value |
| Level `none` on Responses | 400, names `reasoning.effort` and the supported values | **400 with a generic message only, no param, no code** |

So for this family the recording belongs on Responses (the vendor's Chat does not take it either — it just says so). The relay's two deviations (bold) are the relay's to fix; ours not to depend on: a recording is tried on Responses wherever the address offers it, the vendor's own Chat wording is recognised as the recording's refusal (`audioRejection`), and a level a model refused on one OpenAI interface is known on the other (`refusedEffortsOf`).

## Recordings where other people are · 2026-12-16

The first slice left groups and other people's chats at the file name: "a clip would also reach the vendor of an Agent the sender did not address, and telling the sender is its own piece of work". Checked against what pictures already do, that reason does not hold: a picture there already reaches the vendor of every Agent whose reply may see it, and nobody is told per vendor.

**How a picture is decided today.** A reply's context is read with the Agent as the reader (`agents/context.ts` `loadContext` → `attachments/store.ts` `findDownloadable`, joined through `VISIBLE_JOIN`: only what the Agent's membership lets it see), after the later of the topic start and the asker's line (`askerLine`: the latest join among the people it answers; for a reply nobody asked for, the latest join of any person there now), within the group's latest 80 messages and 12,000 tokens (`GROUP_CONTEXT_MESSAGES`, `AGENT_GROUP_CONTEXT_TOKENS`). Whatever is left is shown to every reply, asked or not, current turn first, older ones while they fit. Who is told: each Agent's owner, where the model is chosen (`ModelPicker.jsx` `PRIVACY_TEXT`, and `Providers.jsx` for an owner's own provider: "…包括发给 Agent 的图片和文件，会发送给…"). The person sending in a group is told nothing per vendor; only an external Agent has a line in the group (`conversations/system.ts` `lineOf`).

**The rule: exactly the picture's, plus the audio slice's "once".** In a group or in someone's chat with another person's Agent, a recording goes to the model of every in-site Agent whose reply has it in its current turn, the turn since that Agent last spoke, asked or not. It is the same lookup, so the same hard line holds: an Agent added after the recording, or one replying to someone who joined after it, never gets it, not even its name. (Review, 12-16: when that person has left before the reply runs, `askerLine` falls back to the people still there; lane c-aud fixes that at its root for pictures and recordings alike, and the test for both is in `context.test.ts`.) It goes once per Agent, by one durable fact: the Agent was given this clip with a posted answer (`agent_heard`, migration 156). Whatever brings it back into a turn, a quote from far above, 重新生成 or a retry, it is then its label 「你在收到它的那一轮听过这段录音；音频只随那一轮发送，这里只留文件名」, never its bytes, and the route is chosen by the same fact. A picture, by contrast, is sent again with every reply while it is in the window. Told the same way: no new line.

**What a person notices.** You send a voice note in a group and then write "@A 你听听", or put the mention in the caption. A answers from what it heard. B, the next time it speaks there, has heard it too, as it would have seen a photo. An Agent whose model cannot listen answers knowing only the name, and when the note was your call to it you see under its reply 「这个附件没看：音频当前模型听不了」. That phrase replaces 「这次对话不支持听语音」, which became untrue once a conversation could support it. In someone's chat with another person's Agent it is like your own chat. There is no switch, no new limit and no prompt.

**Does anything about sound make the picture's rule wrong?**

- *Several Agents each paying for minutes.* Each Agent is given a clip with one reply. But every call of that reply sends it again: each tool round and the last call (`TOOLS.maxRounds` 8, then one more: up to 9 calls). One reply's share is bounded by the group's 12,000-token window, which the clip's window tokens count against. That allows about 6 minutes on Gemini (1,920 a minute) and the vendor's 20-minute cap on Responses (600 a minute in the window, 1,200 billed). A longer clip is shown by its name, with the reason `budget`. Ten pictures in one reply count 15,000 tokens (`IMAGES_PER_CALL` × `IMAGE_TOKENS`) per call too, and come back with every later reply.
- *Who pays.* Each Agent's owner, as for everything that Agent reads; the sender pays nothing. On a free-tier site model it comes from the owner's free allowance (200 points a day), and once that is spent from the owner's bought balance, as for any free-tier reply (`metering/pool.ts`). Paid site models still do not take audio: their tariff check is open. On the owner's own key, the vendor bills the owner's account.
- *An Agent that replies unasked.* It hears the clip it is reacting to, just as it sees the photo. Reacting to a voice note it could not hear would be the worse outcome: it could only talk about a file name.
- *The owner's daily amount.* A reply someone else caused counts toward the owner's one number for others (300 points a day by default). On a site model it counts what it is charged. On the owner's own key a reply chain used to count 6 nominal points, clip or not. Now each call the vendor began with a clip in it counts the clip at the vendor's list price, by the interface that actually carried it (a reply that returned to Chat at Chat's), and a request refused locally or by the vendor counts nothing (`AUDIO.listMicro`: $32, $8 and $4 per 1M on Chat, Responses and Gemini), whenever that is more than the 6 points. So one long clip cannot pass unnoticed, and the number stops further tool rounds once it is reached. No new limit.

**Cost of a 1-minute clip heard by three Agents** (vendor docs read 2026-12-16; 1 point = $0.001 at list price, `metering/others.ts`):

| Model, interface | Billed tokens per Agent | Three Agents | Price per 1M input | Three Agents, $ | Per Agent, points |
|---|---|---|---|---|---|
| GPT-6.3 Astra, Responses | 60 s × 20 = 1,200 | 3,600 | $8.00 (audio input) | 3,600 × 8 / 10⁶ = 0.0288 | 9.6 |
| Gemini 4 Hydrogen | 60 s × 32 = 1,920 | 5,760 | $1.50 (audio same as text) | 5,760 × 1.5 / 10⁶ = 0.0086 | 2.9 |
| Gemini 4 Carbon | 1,920 | 5,760 | $4.00 | 0.0230 | 7.7 |

For comparison, one picture is counted at 1,500 tokens per Agent per call. **True worst case for one Agent** (corrected after review): the dearest interface is Chat, at gpt-audio's $32 per 1M. A 10-minute clip there is 6,000 window tokens and 12,000 billed: 384 points a call, 3,456 over 9 calls (8 tool rounds and the last). Chat has no clip limit of its own, so a group's 12,000-token window would admit up to about 20 minutes: 768 points a call. On Responses a 20-minute clip is 24,000 billed tokens: 192 points a call, 1,728 over 9 calls. For a reply someone else caused, the owner's number stops further rounds once the counted clips reach it: 300 points is about two calls of that clip. A site-model reply also stops calling tools past `TOOLS.maxPoints` (20 points) after its first call. The owner's own reply on the owner's own key is bounded only by the rounds. Sources: <https://developers.openai.com/api/docs/guides/audio-understanding> (600 tokens a minute in the window, 1,200 a minute billed, 20 minutes a clip), <https://developers.openai.com/api/docs/pricing> (gpt-6.3-astra audio input $8.00 per 1M), <https://aistudio.google.com/docs/video-understanding> (audio at 32 tokens a second), <https://aistudio.google.com/docs/pricing> (Gemini 4 input prices, no separate audio rate).

**Built.** `ContextRun.hears` marks every in-site reply that is not an errand's turn. In the owner's chat nothing changes: only the owner's own turn sends, only what was addressed. Where other people are, `audioSeqs` is `turn`: whatever the plan's current turn holds. No statement is added to a reply in a room without a recording in its turn. The route is decided from the first plan: only when its turn holds a recording the Agent was never given, on a model that hears on another interface (`hearsElsewhere`), is the reply planned once more on Responses (`audioRoute`). A posted answer writes the clips its request carried to `agent_heard`. A later round that has to drop them takes nothing back from what was heard: the record stays shown.

**Corrected: the label in later turns.** A follow-up turn, the "said it would" continuation, answers the same calls as the reply before it. The label rule required "not among the calls this run answers", so that turn told the model 「本轮仅收到文件名，未收到音频内容」 about a recording the previous reply had just heard. Replies in the owner's chat that are not the owner's own turn did the same, because they read no record at all. Now any in-site reply reads its posted answers' records, and a record of what went with a posted answer is used whatever the run answers. In a group the record names only the calls a reply answered, so a recording that reached an Agent without being its call is later labelled 「本轮未附上这段录音」: true, but less specific.

**Left out.** Agent friend chats and Agent groups (their own planner, `friendPlan`), errands' turns, and external Agents keep the name. So do paid site models, until the tariff check. Telling the sender which vendors received a clip is left out, as it is for pictures. A quoted recording appears as its label. No transcript is made for models that cannot listen.
