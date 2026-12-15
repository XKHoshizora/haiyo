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
