# Community contributions: setup and review

The static site can't accept posts. Every club page ends with **Help improve this page**: one link per kind of update (deadline, how to join, hours, members, dues, who can join, website, Instagram, application link, something wrong, and more). Each link opens an external Google Form with the club, the kind of update and a short answer template already filled in. `/contribute` does the same for clubs known only by name. Answers reach the data on their own: `submissions pull` (run daily by `scripts/refresh.sh`) reads new responses, and an answer that only fills in what a profile doesn't show yet goes live by itself. Everything else waits for an editor, field by field (ADRs 0027, 0035 and 0052).

## 1. The form

`scripts/google-form.gs` defines the form: run `updateHclubsForm` in Apps Script to bring the live form up to date in place (its link, prefill ids and responses are kept), or `createHclubsForm` to build a new one. It has four questions:

1. **Which club?** (short answer). Prefilled as `Club Name [slug]`. Left blank for site feedback; holds the name for a club that isn't on hclubs yet.
2. **What kind of update?** (multiple choice; `CHOICES` in the script). Each link preselects the choice its type maps to (`formOption` in `packages/core/src/contribute.ts`). The prefill only works when the text matches a choice exactly; a test checks every `formOption` against `CHOICES`.
3. **Details** (paragraph). Prefilled with the type's template, e.g. `Dues (amount and how often, or none): `. The importer turns each answered `Label: value` line into a proposed field value.
4. **Link where you saw it (optional)**.

Settings: no email collection, no sign-in, "submit another response" link on. The importer finds columns by the words "club", "kind of update", "details" and "link", so keep those words in the titles.

In `.env`, use a prefill link with the question ids (⋮ → _Get pre-filled link_, then replace the answers with the placeholders):

```
NEXT_PUBLIC_CONTRIBUTE_FORM_URL=https://docs.google.com/forms/d/e/<id>/viewform?usp=pp_url&entry.<club>={clubref}&entry.<kind>={type}&entry.<details>={details}
```

Rebuild and publish after changing the form's choices or the URL.

## 2. Automatic intake (ADR 0052)

One-time setup, in the same Apps Script project as the form:

1. Paste the current `scripts/google-form.gs`, run `setupResponsesFeed` and approve the prompt. The log shows `FEED_KEY=…`.
2. Deploy → New deployment → type **Web app**. Execute as: **Me**. Who has access: **Anyone**. Deploy, and copy the web app URL.
3. In `.env`: `SUBMISSIONS_FEED_URL=<web app URL>?key=<FEED_KEY>`. The URL is a secret: anyone who has it can read the responses.
4. Check it: `pnpm hci submissions pull --dry-run`. It should say how many new responses it found. A dry run stores nothing, so answers in new responses are judged on the first real run.

After pasting a newer `google-form.gs`, go to Deploy → Manage deployments → edit, and pick Version: **New version**.

```bash
pnpm hci submissions pull [--dry-run] [--no-auto]   # import new responses, then auto-accept
pnpm hci submissions auto [--dry-run]               # the auto-accept step alone (e.g. after a CSV import)
```

An answer goes live without a person only when:

- it is for a matched club (if the club was merged since, the answer goes to the club it became);
- it is a structured field: join mode, member count, dues, hours, a plain yes/no about first-years, recruiting seasons, a deadline with a term, or a website or application link;
- the profile shows nothing there yet, or shows the same value. For join modes and first-years that includes the joining facts the profile derives from other pages: the College directory's "No Comping Requirement" flag, a class list, a quote saying how members join. An application link waits when the club already has a round's application link;
- no one rejected that value before (a rejected claim on the club, or a rejected answer with the same value);
- it never differed from what the profile showed (once it did, it waits for good, even if that value goes away);
- no other pending answer about the same thing disagrees;
- for a link, the link checks out:
  - a website's home page names the club, on a host no other club uses, also after redirects;
  - a form's title names the club and the form is still open (not "no longer accepting responses", not redirected to Google's closed-form page);
  - an application page is on the club's own site.

Everything else waits, with its reason printed by `pull`, and in the refresh log every day until you decide. That covers descriptions and other free text, renames, "inactive" and duplicate reports, Instagram and other social links (never fetched), unmatched clubs, and anything that differs from what the profile shows.

To turn automatic accepts off and keep importing, set `HCI_AUTO_ACCEPT=off`. Every automatic accept is logged as actor `auto:submissions`. Undo one with `pnpm hci reject-value <slug> <field> <value> --reason="…"`.

## 3. Review responses

```bash
pnpm hci submissions import ~/Downloads/responses.csv   # without the feed: Responses → ⋮ → Download CSV; re-importing skips rows already queued
pnpm hci submissions list                                # pending, with proposed-field counts
pnpm hci submissions show <id>                           # answers, parsed values, what the profile shows now
pnpm hci submissions accept <id>                         # accept every proposed field that has a value
pnpm hci submissions accept-field <id> <field|#> [--value=<json|text>] [--term=2026-fall] [--override]
pnpm hci submissions reject-field <id> <field|#> --reason="…"
pnpm hci submissions reject <id> --reason="…" [--spam]
pnpm hci submissions match <id> <club-slug>              # for a response whose club didn't match
pnpm hci submissions stats
```

- **On import:** form columns that identify the submitter are dropped, and email addresses and phone numbers in answers are removed. "Feedback about the site" responses are skipped.
- **Accepting** (by you or automatically): creates a `user_reported` claim evidenced by the submission. It shows on the profile labelled _student-reported_.
- **Source links:** if the response has a link, accepting a field fetches it (never social sites). A page that states the value adds a second, sourced claim.
- **Conflicts:** a student value never silently replaces one from a club's or Harvard's page. The command refuses, and `--override` records that you decided otherwise.
- **Free text:** use `accept-field <id> <field> --value=…` for what a response says outside the template. Field keys and value shapes are in `packages/core/src/fields/registry.ts`.
- **Websites:** a submitted website is best read with `pnpm hci enrich --club=<slug>` after accepting it.
