# Switching on Results posts for Dolphins

Operator steps to turn on the admin "Results posts" page for the `dolphins` tenant (KZN
Coastal), with the `dolphins-pipeline` template and bonus points. Background:
[ADR 0026](../architecture/0026-result-posts.md). API and config contract:
[docs/api/result-posts.md](../api/result-posts.md#config-operator-only).

**Before you start:** settle the open question on tie points below with KZNCU. League points
also drive the in-app tables and knockout seeding, not just the posts.

## Open question: points for a tie

The KZN Premier Group 1 log published for 17–18 Oct 2026 gave **0 points for a tie**. The
4/2/2/0 rule below gives **2**. Confirm the tie value with KZNCU (for every KZN Coastal league)
before you set league points, and set **Tie** to 0 if they say 0. Also confirm with the union:

- whether the district leagues (`kc*`, `sn*`, `umz*`, `ugu*`, `ilembe*`) use bonus points;
- that no-result is 2 points (it is 2 in the defaults and below).

## 1–2. Feature flag, template and league points: the operator portal

Sign in to the operator portal (`/platform`), open **Clients → Dolphins → settings** and find the
**Results posts** card. Its checklist shows where the client stands: the flag, the template, how
many leagues have their own points, and a link to the admin page.

1. Tick **Results posts**.
2. Pick **Template → Dolphins Pipeline (KZN Coastal)** (`dolphins-pipeline`).
3. Set the league points (one row per league in the client's catalogue, with its key):

   | Leagues                                                                                                                | Row                                                                                                                       |
   | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
   | `premier`, `promotion`, `premierWomen`, `promotion-women-s-league`, `veterans` (and any other KZN Coastal format)      | Untick **Use default**; Win 4, Tie 2 (see the open question), No result 2, Loss 0; tick **Bonus**: 1 pt at 1.25× run rate |
   | `emcuD1`, `emcuD2`, `emcuD3_s1`, `emcuD3_s2`, `emcuD4_s1`, `emcuD4_s2`, `emcuD5_s1`, `emcuD5_s2`, `emcuU11`, `emcuU13` | Untick **Use default**; Win 2, Tie 1, No result 1, Loss 0; no bonus                                                       |
   | District leagues (`kc*`, `sn*`, `umz*`, `ugu*`, `ilembe*`)                                                             | Leave **Use default (4/2/2/0)** ticked until the union says otherwise.                                                    |

   A row on the default shows one line, "Default: 4 / 2 / 2 / 0, no bonus"; untick **Use default**
   to get the inputs. Leagues with their own points are listed first; **Show: Custom points**
   lists only those. The bonus ratio takes `1.25` or `1,25`.

   KZN Coastal rule: a side bowled out counts as facing its full overs. Production may have more
   leagues than the catalogue in `packages/api/seed-data/dolphins.json` (each format is its own
   league, e.g. a Premier Men T20 and 50-over); the card lists every stored one.

4. Set each league's **Category** (Men, Women, Mixed or Not set). It is used to split top
   performances into men's and women's lists, and is separate from the points: it shows on rows
   that use the default points too. **Not set** sends `category: null`.
5. **Review and save**. The confirm dialog lists each change (flag, template, each league's old
   and new points and category); **Save changes** writes them.

What the card does for you, so you don't have to:

- It reads the client again just before saving and writes back every other feature flag and
  every other league unchanged, so `medicoachSync`, `captainsReports`, `whatsappInvites`… and
  leagues edited elsewhere are kept. (`PUT /platform/tenants/:slug` replaces `features` and
  `leagues` whole; the card does the read–edit–write.)
- It checks the points as the API does (whole numbers 0–20, bonus ratio 1–5) and won't save until
  they're right. **Use default** sends `points: null`, which clears the league's points.
- A save that fails says why in the card (for example a league deleted since the page loaded);
  nothing is half-written.

Notes on points:

- A competition whose admin chose its own points (`pointsExplicit`) keeps them and ignores the
  league's.
- Tenant admins can't change `points`; a leagues save from the admin console keeps them.

The same steps with curl, if the portal is unavailable: [Appendix A](#appendix-a-the-same-with-curl).

## 3. Premier: re-run the CSA import

Premier Men and Women are scored on the CSA site this season, so their results reach Smart
Club only through the CSA import, which now stores results as well as scorecards. Re-run it
for **17–18 Oct 2026 and every later Premier weekend**, and after that each Premier weekend
before admins make the posts: [csa-premier-import.md](csa-premier-import.md#run-it).

Premier will be **scored live in Medicoach from the second half of this season**. From then
on the results arrive through the normal sync and the import is no longer needed. Stop running
it for those weekends (an imported result never overwrites a live one without
`--overwrite-results`).

## 4. WhatsApp change alerts

Done: Meta approved `result_posts_changed_v1` on 18 Dec 2026 and it is registered
([whatsapp-templates.md, appendix result_posts_changed_v1](whatsapp-templates.md#appendix--result_posts_changed_v1-results-posts-changed--approved)).
Admins with a cell on their profile get the alert by WhatsApp as well as email; without one,
by email only (WhatsApp is logged `no-cell`).

## 5. Tell the admins

- The page is under **Union office → Results posts**. It opens on the weekend just played
  (Monday and Tuesday) or the current one.
- Unconfirmed results are included and flagged; confirming them in Fixtures clears the flag.
- **Ask admins to add their cell numbers on the Results posts page** (it offers this to any
  admin without one), so they get WhatsApp alerts once the template is approved. They set it
  themselves (`PUT /me/cell`); nobody else can. Without one, they get email alerts only.

## 6. Verify

1. `curl -s $API/tenant -H 'x-tenant: dolphins' | jq '{features, resultPosts}'` shows
   `resultPosts: true` and the template.
2. As a Dolphins admin, **Results posts** is in the nav. Open last weekend: the readiness card
   counts look right, and every slide renders.
3. Pick one league and compare its log (P/W/L/BP/PTS, NRR) with the union's published log.
   Then open **Fixtures & Venues → Leagues & tournaments** for that league: the in-app table
   shows the same points and a BP column.
4. Premier shows played, with the CSA-imported results and BAT/BOWL lines.
5. Download the ZIP: every PNG is 1080 × 1080 with the brush headings in the marker font.
6. After the next sync that changes a downloaded weekend, the nav shows a gold dot and the
   downloader gets the email (and the WhatsApp once approved).

Locally, `npm run dev:local:demo` seeds a Premier weekend with every case the page explains
(`packages/api/src/seed-demo-result-posts.ts`).

## Rollback

In the operator portal, on the client's **Results posts** card, untick **Results posts**, then
**Review and save**. (With curl: [Appendix A](#rollback-with-curl).)

The page, the route and the change alerts stop at once. Stored download fingerprints stay (no player
data; they are kept, not deleted, and simply stop being watched) and nothing else changes.

League `points` are separate: they keep driving the in-app tables and knockout seeding with
the flag off. To go back to the old tables, tick **Use default (4/2/2/0)** on the affected leagues and save
(with curl: send them with `points: null`).

## Appendix A: the same with curl

For when the portal is unavailable.

```bash
API=https://<api host>; T=<operator Cognito id token>; SLUG=dolphins
```

`PUT /platform/tenants/:slug` **replaces** `features` and `leagues` whole. Always read the stored
value, edit it, and write all of it back (as below). A PUT with only
`{ "features": { "resultPosts": true } }` would switch every other feature back to its default.

### Feature flag and template

```bash
curl -s -H "Authorization: Bearer $T" $API/platform/tenants/$SLUG > tenant.json
jq '{features: ((.features // {}) + {resultPosts: true}),
     resultPosts: {template: "dolphins-pipeline"}}' tenant.json \
  | curl -s -X PUT -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
      --data @- $API/platform/tenants/$SLUG | jq '{features, resultPosts}'
```

Check the response still has every flag that `tenant.json` had (`medicoachSync`,
`captainsReports`, `whatsappInvites`…), plus `resultPosts: true`.

### League points

List what is stored and adjust the two key lists before writing:

```bash
jq -r '.leagues[] | "\(.key)\t\(.label)\t\(.points // "-")"' tenant.json
```

```bash
jq '{leagues: (.leagues | map(
      if (.key | IN("premier","promotion","premierWomen","promotion-women-s-league","veterans"))
        then .points = {win:4, tie:2, noResult:2, loss:0, bonus:{minRunRateRatio:1.25, points:1}}
      elif (.key | startswith("emcu"))
        then .points = {win:2, tie:1, noResult:1, loss:0}
      else . end))}' tenant.json \
  | curl -s -X PUT -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
      --data @- $API/platform/tenants/$SLUG \
  | jq -r '.leagues[] | "\(.key)\t\(.points // "-")"'
```

The route validates `points` (whole numbers 0–20, ratio 1–5) and refuses to drop a league clubs
still use. A league sent without `points` keeps its stored value; `points: null` clears it.

### Rollback with curl

```bash
curl -s -H "Authorization: Bearer $T" $API/platform/tenants/$SLUG > tenant.json
jq '{features: ((.features // {}) + {resultPosts: false})}' tenant.json \
  | curl -s -X PUT -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
      --data @- $API/platform/tenants/$SLUG | jq '.features'
```
