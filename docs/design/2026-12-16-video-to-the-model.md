# Video to the model, and hold-to-talk: investigation · 2026-12-16

Investigation only; nothing here is built. The owner set the order: audio first, video later, hold-to-talk later. Vendor pages were read on 2026-12-16 unless marked otherwise. "Not verified" means I could not open a primary page that says it.

## Video: what happens today

- **Upload.** Any file up to `ATTACHMENT_MAX_BYTES` (1 GiB by default, `config.ts`) is accepted. Its type is decided from its bytes (`attachments/sniff.ts`, the `file-type` package): `video/mp4`, `video/quicktime`, `video/webm` and so on. It is never inline. The photo picker accepts `image/*,video/*` (`Composer.jsx`). The clip plays in the bubble through byte ranges (`ui/MediaBody.jsx`, `attachments/routes.ts`).
- **To the model: the file name only.** In `buildContext` a video is neither an image, audio nor a PDF, so it falls to the text branch. Its first 4 KiB fail `startsLikeText`, and the file is omitted as `not_text`. The sender reads 「这个附件没看：内容不是文字，看不了」, which is true but not the real reason. The first slice would add a `no_video` reason.
- **Catalogue.** 143 of 697 models are marked `videoIn`: Google 36, Alibaba 35, ByteDance Seed 13, Moonshot 8, Zhipu 8, Meta 8 and others. No OpenAI or Anthropic model is marked. The mark 「看视频」 exists, hidden (`ModelMarks.jsx`, `shown: false`).
- **The adapters we have.** The installed Google adapter sends a user file part as `inlineData` with its media type, the same way audio already goes. The OpenAI adapter refuses any file part that is not a PDF (`UnsupportedFunctionalityError`), so `video_url` on Chat, like `input_audio` on Responses today, would have to be written on the wire by our gateway.

## Who takes video, and how

| Vendor and interface | Shape | Inline limit | Length and size | Billing | Source |
|---|---|---|---|---|---|
| Gemini (generateContent) | `inlineData {mimeType, data}`, or a Files API file; public YouTube URL | Total request 20 MB per the video page's inline section (its table says 100 MB; the files page says to use the Files API above 100 MB, so the pages disagree) | 1M context: 3 h at low resolution, 1 h at default; Files API 2 GB a file, kept 48 h | 1 frame/s by default; 258 tokens a frame (66 at low resolution) plus audio at 32 tokens/s ≈ 300 tokens/s (≈ 100 at low). Price as text: Gemini 4 Hydrogen $1.50, Neon $3, Carbon $4 per 1M | aistudio.google.com/docs/video-understanding, /docs/files, /docs/pricing |
| OpenAI Responses, GPT-6.3 Astra only | A `video_read` tool plus `input_video_reference` with a Files API `file_id` (`purpose: user_data`), or `execution: client`, where our server answers each read with frames and audio clips | None for the video itself; each frame or audio data URL ≤ 50 MiB, all inline < 512 MiB | Maximum duration and upload size not stated; MP4 in the example | Agentic: you pay for the frames and audio the model chooses to read (audio at 20 tokens/s), with no tool fee. A cost per minute cannot be fixed in advance | developers.openai.com/api/docs/guides/tools-video-understanding |
| OpenAI Chat Completions | None for video | — | — | — | Same page (Responses examples only); not stated for Chat |
| Qwen VL on Model Studio, OpenAI-compatible | `{type:"video_url", video_url:{url:"data:video/mp4;base64,…"}, fps}`, or `type:"video"` with a list of frame images | base64 string < 10 MB; request ≤ 128 MiB | Qwen3.5 and later: 2 s to 2 h, URL ≤ 2 GB; MP4, AVI, MKV, MOV, FLV, WMV; up to 64 videos | Frames at `fps` (default 2), ≈ ⌈frames/2⌉ × (h/32) × (w/32) tokens; **the audio track is not understood** | alibabacloud.com/help/en/model-studio/vision |
| Qwen-Omni, same interface | `video_url` (data URL allowed), or frame images; Qwen3.8-Omni-Flash on Responses takes `input_video` | base64 < 10 MB | qwen3.8-omni-flash: 2 h, URL ≤ 2 GB; qwen3-omni-flash: 150 s and one modality besides text | Picture and sound billed separately; no formula given | alibabacloud.com/help/en/model-studio/qwen-omni |
| Kimi (Moonshot) | `video_url` with `ms://<file-id>` after an upload (`purpose:"video"`); base64 not documented | — | ≤ 500 s in total per request, and earlier turns count again; ≤ FHD advised; request < 100 MB | Dynamic tokens, with an estimate API | platform.kimi.ai/docs/guide/use-kimi-vision-model |
| MiniMax | `video_url` with a URL or base64, or `mm_file://<id>` | ≤ 50 MB by URL or base64 | ≤ 30 min; Files API ≤ 512 MB; MP4, AVI, MOV, MKV; a video stream is required | Not stated | platform.minimax.io/docs/api-reference/text-openai-api |
| Anthropic Messages | None | — | — | — | Not re-read today; the Messages reference read 2026-12-15 lists text, image, document, search_result |
| DeepSeek, xAI | None found | — | — | — | Not re-read today (12-15: DeepSeek text and images; xAI's video API is generative) |

**What a minute costs.** Gemini 4 Hydrogen at default resolution: about 18,000 tokens, $0.027; at low resolution about 6,000 tokens, $0.009. GPT-6.3 Astra depends on what it reads. At 1 frame/s of 768×432 (about 404 tokens a frame, by the vision formula read 12-15, not re-read) plus the soundtrack, that is about 25,500 tokens, $0.20. Note the group window: at 12,000 tokens, a group reply could show about 40 s of default-resolution Gemini video, 2 minutes at low resolution.

**Reading length and size without a dependency.** The size is already stored (`attachments.size`).

- MP4 and MOV (ISO BMFF): the same box walk `attachments/audio.ts` already does for M4A. `moov` → `trak` → `mdia/hdlr` `vide`/`soun`, `mdhd` timescale and duration, `tkhd` width and height. The difference is that a camera file often has `moov` at the end: the top-level box sizes tell where it is, so read the head, then one ranged read of the tail. The blob store already serves ranges (`blob.ts`).
- WebM and Matroska: EBML variable-length integers. Segment `Info` holds `TimecodeScale` and `Duration` (a float), and `Tracks` holds `TrackType` (1 video, 2 audio). Browser recordings often have no `Duration`; then the last cluster's timecode has to be read, as `audio.ts` reads an Ogg file's last granule.
- Each is about 100 lines with tests, the size of `audio.ts`. The WebM track check is also what hold-to-talk needs (below).

**Smallest first slice.** Video in the same place audio now goes, own chat and other rooms alike, to **Gemini only**, **inline**, for an MP4, MOV or WebM whose duration the header gives and whose base64 fits the existing 20 MiB call ceiling. That is about 15 MiB of video, roughly 10–15 s of a phone's 1080p clip. Its room and hold are 300 tokens/s from that duration. Everything else keeps the name, with a true `no_video` or `video_length` reason, and the mark 看视频 is shown where it resolves to yes. What a longer clip needs comes next and is a product question: an upload to the vendor's file store, kept 48 h by Gemini and until deleted by OpenAI unless an expiry is set. Qwen through `video_url` (base64 < 10 MB, no sound for the VL models) and OpenAI's agentic `video_read` are each a piece of their own.

## Hold-to-talk: investigation

**What recording in the page needs.**

- *Permission.* Our pages send `permissions-policy: camera=(), microphone=(), geolocation=()` (`app/service/src/web.ts` `pageHeaders`, pinned by `tests/web-client.test.ts`; the admin host has the same line in `admin/files.ts`). `microphone=()` forbids `getUserMedia` for audio in browsers that enforce the header, so the site's line must become `microphone=(self)`. The admin host keeps `()`.
- *Formats per browser* (MDN not opened today; from vendor guides and the 12-15 research, not verified). `MediaRecorder` writes `audio/webm;codecs=opus` in Chrome and Edge; Firefox writes Ogg or WebM with Opus; Safari since 14.1 writes `audio/mp4` (AAC). Chrome's MP4 muxer was announced as a desktop dev trial at M120 (blink-dev "Intent to ship: MP4 container support for MediaRecorder"). Its stable milestone, and Safari's WebM support from 18.4, are from secondary sources: not verified.
- *Fit with what the model takes.* Today's slice takes WAV, MP3, M4A and Ogg, not WebM, because the sniffer cannot tell audio-only WebM from video. Responses and Gemini both list WebM (developers.openai.com audio guide; aistudio.google.com/docs/audio), so the WebM track check above would open it. The simplest path that every interface takes, Chat included: decode the recording in the page (`AudioContext.decodeAudioData`), downmix and resample to 16 kHz mono (`OfflineAudioContext`), and write a WAV header, all with browser built-ins. That is 32 KB a second, about 1.9 MB a minute; its duration is exact; it plays everywhere. LobeChat does the same for its voice messages (its `normalizeRecording.ts`, per the 12-15 research).
- *The iOS shell.* It is not in this checkout: it lives on `origin/lane/mac-app-shell` under `app/ios`. Its `Info.plist` has `NSMicrophoneUsageDescription` = 「用于录制视频后发送到聊天中。」, which would have to name voice messages too. `PageNavigator.swift` is the `WKUIDelegate` but does not implement `webView(_:requestMediaCapturePermissionFor:initiatedByFrame:type:decisionHandler:)` (iOS 15). Without it, WebKit asks its own per-site question on top of the system's. Granting `.microphone` for the shell's own origin and main frame only removes that. Apple's page did not render, so this behaviour is not verified.
- *What Apple review would ask* (App Review Guidelines, read 2026-12-16):
  - 5.1.1(ii): the purpose string must "clearly and completely" describe the use, including that a note may be sent to the AI provider of the Agents that receive it.
  - 5.1.2(i): disclose sharing "with third-party AI" and get explicit permission. This already applies to pictures, and the store draft's privacy work covers it.
  - 2.5.14: show a clear indication while recording.
  - 5.1.1(iv): offer an alternative when the microphone is refused. Typing remains.

**Sound, text, or both?**

| Product | A voice note is sent as | Text | Source |
|---|---|---|---|
| WeChat | Sound | The receiver can turn a note into text; newer versions add hold-to-convert | ifanr.com/app/1407866 (2021), m.gmw.cn 2026-08 report; press, not WeChat's own page |
| Telegram | Sound (Opus) | The receiver taps →A to transcribe; non-Premium users get a limited number | core.telegram.org/api/transcribe |
| WhatsApp | Sound | The receiver can turn on transcripts | blog.whatsapp.com/introducing-voice-message-transcripts |
| ChatGPT | Dictation: speech becomes text in the box, which you edit and send as text; Voice is a separate live mode | Yes, before sending | help.openai.com/en/articles/12168547-voice-dictation-faq |
| Doubao | The Doubao input method writes speech as text and offers "send on release" | Yes, before sending | apps.apple.com/cn/app/id6752316550; the chat screen of the Doubao app itself is not verified |

**Recommendation: send it as sound** (the owner's ruling, 2026-12-16: sound). Between two people a voice note is a voice note: WeChat, Telegram and WhatsApp send the recording, and the text is the receiver's on request. ChatGPT and Doubao turn speech into text because the only listener is the assistant and you check the words before they go. In Haiyo a group has people in it too, and they should hear the voice. An Agent whose model listens hears it as it hears a sent file now. One whose model cannot gets the name, and the sender sees that under its reply, until a later receiver-side transcript, which is the "text" half in WeChat's form. Recording itself: hold to record, release to send, slide away to cancel; record 16 kHz mono WAV in the page; no new limit beyond the vendor's 20 minutes, the existing 20 MiB ceiling, and a group's window.
