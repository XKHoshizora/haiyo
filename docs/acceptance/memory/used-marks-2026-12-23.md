# 用上了: measured 2026-12-23 (invented conversations)

Does a review point at the right reply for a newly learned note (`MEMORY.learn.used`)? `app/service/scripts/calibrate-memory.mjs --mode used`: the service's own request and parser, 30 conversations a half (15 zh, 8 ja, 7 en). The held-out half was written by someone who had seen no score. Bar, set before any run: no wrong mark, and at least 27 of 30 conversations exactly right.

| Model | Half | Exactly right | Wrong marks | Missed uses | |
|---|---|---|---|---|---|
| claude-haiku-5-5 | tuning | 30 / 30 | 0 | 0 | PASS |
| claude-haiku-5-5 | held-out, once | 30 / 30 | 0 | 0 | PASS |
| deepseek-v4-pro | tuning | 22 / 30 | 1 | 7 | FAIL |

What the question costs the notes (`--mode review --used`, claude-haiku-5-5, the 60 windows of 2026-11-20): 56 pass without it and 56 with it, one lost and one gained; the floor is 56. PASS, with nothing to spare.

Decision: `used` is `on` as shipped. The verdict is claude-haiku-5-5's: a site whose memory model is weaker should keep it `off`, or run the tuning half on its own model first.

Before these runs, the first tuning run had two wrong marks, both where the owner had said the fact themselves earlier in the conversation. The answer now has to copy those words (`said`), and the program refuses a claim that has any.

After them, an independent review found that a reply could be judged a second time by the next review, without the owner's line it answers. It is now offered only to the review whose window holds every line it answers. No word of the prompt changed. The bench follows the same rule, so a reply that opens a conversation is no longer asked about: that takes an offer away in 2 of the tuning conversations and 4 of the held-out ones. The numbers above were taken with those offers still in the request.
