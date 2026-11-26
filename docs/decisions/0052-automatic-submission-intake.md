# 0052: Automatic submission intake

**Status:** accepted (owner, 2026-10-28). Amends ADR 0035 and ADR 0045's "a person reviews every update".

## Context

Community answers reached the data only through a manual loop: download the form's responses as CSV, `submissions import`, then `show` / `accept-field` / `reject-field` each answer, then rebuild and publish. The owner found that too much to do by hand ("this is too much to make me do manually") and asked for form answers to update club pages automatically.

Two parts of the loop were manual for different reasons:

- **Getting the responses** needed a person to download a file. Nothing technical required that.
- **Accepting** existed because the form is anonymous. Anyone can type anything, so a person checked every answer first.

The owner chose "fill blanks only" from three options: everything goes live, only source-backed answers go live, or only answers that fill a blank go live.

## Decision

**Pull.** `scripts/google-form.gs` gains a web app (`doGet`) that returns the form's responses as CSV, with the same columns as the sheet's download. It answers only a request carrying a random key kept in Script Properties (`setupResponsesFeed`). It outputs question answers only, never a respondent email. `pnpm hci submissions pull` fetches it (`SUBMISSIONS_FEED_URL`, a secret; never logged and flagged by `privacy-scan`) and runs the existing importer. That importer is unchanged: it drops personal columns, strips contact details and skips rows already imported.

**Auto-accept.** `pull` then runs `autoAcceptSubmissions` (`submissions auto` runs that step alone) over every pending submission. An answer goes live on its own, through the same `acceptProposal` an editor uses (a tier-9 community claim evidenced by the submission), only when all of these hold:

- The submission matched a club. A club merged since the import is followed to the club it became, and the submission is repointed there (logged like `submissions match`).
- The field is structured and read deterministically (`AUTO_FIELDS`): join mode, member count, dues, hours per week, first-years (a plain yes/no only), recruiting seasons, a deadline (with a term, a clear date, and within a year of when it was sent), or a website or application link.
- The profile shows nothing for it yet ("blank"), or shows the same value ("same", which adds corroboration and changes nothing). Values are compared as the registry normalizes them. Join modes count as one set. Links count per group: websites, or application links.
- Join modes and first-years are also read against the projected joining facts (ADR 0041), which come from more than the field itself: a class list, the College directory's "No Comping Requirement" flag, the quote behind an open mode. An answer fills a blank only when those facts say nothing yet, so "comp" never lands beside the directory's no-comp flag.
- An application link waits when the club has any current round's application link (`cycle.application_url`), which the profile features.
- The value wasn't rejected before: no rejected claim of it in the club's family (a website: any rejected link to the same site), no rejected answer with it, and the submission isn't a near-duplicate of a rejected or spam one. Otherwise a rejected prank comes back the next day.
- The answer never differed from the profile. When it does, a note is added to the proposal, and it waits for good, even after the value it differed from is rejected.
- No other pending answer about the same thing says something different.
- For a link, its own page checks out:
  - **Website:** the home page names the club (`siteIdentity`, the website finder's rule) on a host no other club uses and that is never a club's site, both as submitted and after redirects. It also gets the finder's identity claim, so it is "probable" and gets crawled.
  - **Form:** the title names the club and the form still takes responses: neither `check-forms`' closed-form wording (`CLOSED_FORM_TEXT`) in the full page nor a redirect to Google's `/closedform`.
  - **Application page:** it sits on the club's own site (the same `siteKey` as its website; a shared or generic host such as docs.google.com has none, so it never matches).
  - Social accounts are never fetched (§21), so they always wait.

An answer that throws (a bad value, a database error) waits with the error as its reason; the others still run.

Everything else waits for a person, with a reason, listed in the pull's output (in the refresh log): free text (descriptions, eligibility notes), renames, former names, "inactive" reports, duplicate reports, unmatched clubs, unreadable answers, and anything that differs from what the profile shows. The conflict guard of ADR 0035 is unchanged for those.

**Audit trail.** Every automatic accept is an `editorial_decision` by `auto:submissions` with the reason `auto-1: filled a blank` or `auto-1: agrees with what the profile shows`. It is undone like any claim (`hci reject-value`).

**Schedule.** `scripts/refresh.sh` runs `submissions pull` right after saving the pre-refresh projection. A failure doesn't stop the refresh, and the projection diff counts what went live, so the refresh republishes the site. With `SUBMISSIONS_FEED_URL` unset, the step does nothing. `HCI_AUTO_ACCEPT=off` keeps importing but accepts nothing.

**Copy.** The form, `/about`, `/feedback`, `/for-clubs` and the send confirmation no longer say a person checks every answer. They say new details can show within a day and that a person checks anything that changes what a page says.

## Consequences

- A student or officer who fills in a missing fact sees it on the profile after the next refresh, with no step by the owner.
- The risk the owner accepted: a wrong or prank value for a field nobody had filled can show until someone notices. Values still pass the registry's schemas and the parsers' plausibility limits (member counts ≤ 5,000, hours ≤ 80), and a value never replaces one from a club or Harvard page. A later sourced value from a crawl outranks a community one (tier 9).
- A pending answer that waits stays pending, so the queue is re-judged each day. An answer becomes automatic once its blocker goes away (for example, after `submissions match`).
- The feed URL is a bearer secret. Anyone with it can read the anonymous responses. Rotating it means deleting `FEED_KEY` in Script Properties and running `setupResponsesFeed` again.
- Clubs still aren't verified (M5). An officer's answer has the same weight as a student's.
