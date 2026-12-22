# One more layer in front of the back office (2026-12-23)

Owed before the real site gets a second human administrator (`2026-12-07-admin-foundation.md` §4.4). Nothing here is built.

**Today** (`app/service/src/`): an address of its own, 404 on any other host (`admin/host.ts:30`) and writes only from its own pages
(`app.ts:871`); password and authenticator code, no sign-up (`admin/auth.ts:151`), a login of 30 days at most, 7 unused
(`admin/auth.ts:37`, `admin/sessions.ts:15`); 10 tries a minute per account, 60 per address (`admin/routes.ts:180`); an audit row, a log
line and a daily mail for what operators do (`admin/audit.ts:98`, `:131`, `:345`). **Still open:** anyone on the internet reaches the
sign-in page, so one hole in our own login is enough; and a code typed into a copied page works for whoever made it (CISA: codes are
phishable, passkeys are not [1]).

| What others put in front | Closes | Costs the owner | |
| --- | --- | --- | --- |
| Identity-aware proxy: Cloudflare Access [2], Google IAP [3] | both: without a pass nobody reaches our code | one touch a month per device | **this** |
| Passkeys in our own login | the copied page only | nothing | needs a new package; later, as a comfort |
| List of allowed addresses, as GitHub Enterprise [4] | both, while nobody moves | an edit at every new network | no; OWASP: not enough alone [5] |

**Recommended: Cloudflare Access before the admin address only, its login a passkey** (offered since 2026-11-06 [6]). First time on a
device: one mailed code and one fingerprint. After that: one fingerprint when Cloudflare's pass runs out, a month at its longest [7];
"never again" is not to be had there, but our own login asks for password and code at least that often already. The people's site is not
touched. **Price:** 0 up to 50 people [2]; no page says whether passkeys
are in the free plan. If they are not, "sign in with your Cloudflare account", a new team's default [8], takes their place.

**What he clicks, once:** in Cloudflare, Zero Trust → a team name → the Free plan (it asks for a payment method and charges nothing [9]) →
login method Passkeys → a new application for the admin address, session one month, allowed: the administrators' e-mail addresses. Then
he sends us the team name and the application's AUD tag (neither is secret). A later administrator is added to that list first.

**What we build:** `ADMIN_ACCESS=<team>,<aud>`; unset, all is as today. Set, the admin host answers only requests whose
`Cf-Access-Jwt-Assertion` that team signed for that application, else 404 (in `host.ts`, before any route, Node's own crypto). Without
this check the layer is decoration: Railway answers whoever names the admin host to it directly, and Cloudflare asks for it too [10].
Beside a valid pass `cf-connecting-ip` is the address the limits and the security log count. The admin app sends `X-Requested-With`, so a
pass that ran out is a 401 and a reload, not 「连不上服务器」 [7]. The two command-line invite commands get no pass: 邀请码 in the back office
replaces them. Tests: no pass, another application's, an expired, an altered and a right one, signed with a key of the test's own.

**If Cloudflare is down** pauses already set stay, and the site goes on unless its own address runs through Cloudflare too (to be
looked up). On 2025-11-18 new Access logins failed while passes already given
worked, and nobody got in unchecked [11]. The way around needs Railway alone: `ADMIN_ORIGIN` set to the service's own Railway address and
`ADMIN_ACCESS` removed; password and code then guard it as today. Leaving the vendor for good is the same removal.

**Order:** build with the variable unset → acceptance site → real site → only then the second administrator.

[1] [CISA](https://www.cisa.gov/sites/default/files/2025-12/guidance-mobile-communications-best-practices_508c.pdf) ·
[2] [plans](https://www.cloudflare.com/plans/sase-zero-trust.md) · [3] [IAP](https://cloud.google.com/iap/pricing) ·
[4] [GitHub](https://docs.github.com/en/enterprise-cloud@latest/organizations/keeping-your-organization-secure/managing-security-settings-for-your-organization/managing-allowed-ip-addresses-for-your-organization) ·
[5] [ASVS 5.0, 8.4.2](https://github.com/OWASP/ASVS/blob/master/5.0/en/0x17-V8-Authorization.md) ·
[6] [Access passkeys](https://developers.cloudflare.com/changelog/post/2026-11-06-access-passkeys/) ·
[7] [sessions](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/) ·
[8] [default login](https://developers.cloudflare.com/changelog/post/2026-06-18-cloudflare-idp-default/) ·
[9] [setup](https://developers.cloudflare.com/cloudflare-one/setup/) ·
[10] [checking the pass](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/) ·
[11] [Cloudflare's report](https://blog.cloudflare.com/18-november-2025-outage/). Read through web search, not page by page.
