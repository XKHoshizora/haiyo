# A model that can listen gets the audio · 2026-12-15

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
