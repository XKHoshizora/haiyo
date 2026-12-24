# The last points of a day, between two rounds of a reply · 2026-12-24

The owner's ruling: a day's points look at what is **spent**, never at a guess of what comes. While something is left the next call goes; a day that ends below zero shows 0. Single calls, searches, pictures and the owner's number for others already follow it. The rounds of one reply did not: another round of tools needed the next call's most *and* the renewed room for a last call to fit what was left, about 30 points in a long chat. Below that a reply looked something up once and could not look again.

## What is read

Before each call after the first, under the owner's account lock, one question: **has the reply itself already spent what it may use?** What it may use is the allowance and the balance as its model's class may take them, less what the owner's *other* running replies were promised. What it spent is what settlement would charge now: its rounds at their reported use, its searches at what they were charged, and a picture it has drawn.

- Something left: another round.
- Nothing left: the next call is its last, as before. A reply that has started is never refused.

`TOOLS.maxPoints` (20 a reply), the chain budget, the owner's number for others and the friend share stay as they are; they count spent points only since 12-12 and 12-24.

The other replies' promises stay in the sum. They are what those replies may still use, and the start of a single call reads them the same way (it waits for them). A reply that started beside others was promised at least its first and its last call, so it goes on until it has really used that.

## What is held

As before: what it has spent, the next call's most and, on the free allowance, the room for a last call. What fits is promised; the rest is held *over*, promised to nobody. So no other reply's promise is ever touched. "Held over once, last call from then on" goes: it was the guess in another form.

## A search between two rounds

A search asks the same question. What the reply's own calls hold beyond what they have spent is that guess again, and refuses nothing: the search is held at its price, or at the last of what the reply may still use, and is refused only when nothing of it is left. What it takes of the calls' promise they hold *over* from then on, and get back when the engine does not answer. The other replies' promises stay as they are.

A picture keeps its rule: it is promised what is left beside every hold, the reply's own too, and is refused when that is nothing. What its price passes the day by is the site's, and its price is a number of the back office, up to 500 points and more with pictures to work from; a reply passes the day by some 30 at most (below).

## What can overshoot, and by how much

Each reply passes what it could use by at most **two calls**: the round that used the last of it, and its last call. On a free model the site pays that; on a paid one it is the person's own debt, as today. A reply that started alone could already pass by two calls (its first and its last); new is that one that started beside others can. A search adds nothing to it: it is charged at most what was left when it was made.

The worst case, 50 replies at once on the free model (Luna: 70 micro-points a token in, 350 out, 4,096 out at most, a context of 200,000), each with a full context and every byte a token: 50 × 2 × 15.17 = **1,517 points, $1.52**. To run beside each other they must first have been promised 50 × 11.89 = 595 points that were there; a day's 100 free points let 8 run. In measured tokens (0.3 to 0.5 a byte) it is about half.

| Shared pot | Rule |
|---|---|
| The person's day (allowance, balance) | spent only; this change |
| The owner's number for others, the friend share, a chain's budget | spent only already; not touched |
| The site's day, models | there is no stop, only a warning (`SITE_MODELS_WARN_USD_PER_DAY`); $1.52 needs none |
| The site's day, searches and pictures (`siteUsdPerDay`) | **keep their estimate**: taken before each request under one row's lock, so no number of replies can pass it |

A trial with a total of its own does not exist in the code.
