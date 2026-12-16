# Results posts: manual check on the dev stage

These are the checks the local e2e suite (`npm run test:e2e:result-posts`, see
[e2e/result-posts/README.md](../../e2e/result-posts/README.md)) can't make: real SES, Meta
WhatsApp, medicoach, the EventBridge cron, Cognito, and phones. Run them on the dev stage
after the suite passes and before switching the feature on in prod. The checks take about 30
minutes plus one cron interval, and need two people: one with the admin login, and one with a
medicoach scorer login for a dev fixture.

## Before you start

- [ ] The dev tenant has Results posts on, with a template and league points, as in
      [result-posts-enable.md](result-posts-enable.md).
- [ ] The dev medicoach sync is configured: `MedicoachSyncUrl` and `MedicoachSyncSecret`
      are set, and the Medicoach sync page shows a recent successful run.
- [ ] Pick a weekend in the last 7 days with at least one released series whose fixture
      is linked to medicoach.
- [ ] Note the cell number and email of the admin doing the checks.

## 1. Page and download (desktop Chrome, then Safari)

- [ ] Sign in as the admin with Cognito. "Results posts" is in the nav, and the weekend loads
      with no error.
- [ ] "Download N posts (ZIP)" (N is the number of slides showing) gives a zip. Open three
      PNGs: the fonts (brush headings), logos and background are all drawn. **In Safari, check
      the first slide's images especially.**
- [ ] The page says "Watching for changes until …" with the right date (the last day plus
      7 days). A single slide's "Download PNG" does not start the watch: only the ZIP does.

## 2. A real change from medicoach

- [ ] In medicoach, change the score of one fixture in that weekend and save it.
- [ ] Back in Smart Club, press "Refresh from Medicoach". A "Refreshed from Medicoach" message
      shows and the "Data as at …" time moves on. The banner "Changed since … downloaded these
      on …" lists the match, and its slides show "Changed".
- [ ] Within a few minutes, **one email** arrives at the admin's address from the real SES
      sender. It has the change lines and a link that opens this weekend's page on the dev
      domain. Check it isn't in spam.
- [ ] A second "Refresh from Medicoach" sends no second email.

## 3. The cron, with nobody on the page

- [ ] Change the same fixture again in medicoach, then close the page.
- [ ] After the next 15-minute cron run, the nav shows the gold dot. Within the quiet-hours
      window (07:00 to 20:00 SAST), a second email arrives, unless one was sent less than
      12 hours earlier (the throttle). Note which one happened.
- [ ] In CloudWatch, the cron's log for the run shows `resultPosts` with `notified` or
      `held`.

## 4. WhatsApp (only once Meta has approved `result_posts_changed_v1`)

- [ ] The template is marked approved in `packages/api/src/notify/whatsapp-templates.ts`
      and deployed. Until then, the notice log shows `template-pending`. That is expected:
      skip to section 5.
- [ ] Add your cell number where the page says "Get WhatsApp alerts when these posts change —
      add your cell number". The line changes to "WhatsApp alerts go to …".
- [ ] Make another medicoach change more than 12 hours after the last notice, or ask an
      operator to clear `lastNotifiedAt`. The phone gets the template with the union,
      weekend, change count and link, and no player names.
- [ ] Remove the cell. The prompt comes back.

## 5. Mobile (an iPhone and an Android phone)

- [ ] On a 390px-wide phone screen, the page fits with no sideways scroll, the slide gallery
      scrolls, and "Download N posts (ZIP)" saves a zip, or on iOS offers to share it.
- [ ] The email link opens the page on the phone after signing in.

## 6. Clean up

- [ ] Put the medicoach fixture back to its real score, and "Refresh from Medicoach".
- [ ] "Mark as handled" clears the dot and the banner.
- [ ] Remove your cell number if you don't want dev alerts.

Write down anything that failed, with the time and the admin's email, so it can be traced
in the logs.
