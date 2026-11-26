import { and, asc, eq, inArray, ne } from "drizzle-orm";
import {
  getField,
  normalizeUrl,
  parseFieldValue,
  siteKey,
  stableStringify,
  type DateValue,
  type FieldKey,
  type Joining,
  type LinkValue,
  type ResolvedField,
} from "@hci/core";
import { SITE_IDENTITY_EXTRACTOR, clubFamily, schema, upsertClaim, type Db, type Queryable } from "@hci/db";
import { excludedSiteHost, headingNamesClub, siteIdentity, titleNamesClub, type ClubNames } from "../sites/candidates";
import type { SnapshotStore } from "../snapshots/store";
import type { SourceFetcher } from "../types";
import { CLOSED_FORM_TEXT } from "./check-forms";
import { fetchSubmittedPage, type FetchedPage } from "./submission-evidence";
import {
  SubmissionReviewError,
  acceptProposal,
  importSubmissions,
  matchSubmission,
  parseFormTimestamp,
  previewCommunityValue,
  type ImportResult,
} from "./submissions";

/**
 * Automatic intake of community submissions (ADR 0052, amending 0035). `submissions pull`
 * reads the form's responses from its Apps Script feed (scripts/google-form.gs) and imports
 * them; then every pending answer that only fills in what a profile doesn't show yet goes
 * live on its own, as the same tier-9 community claim an editor's accept writes. Anything
 * that would contradict what the profile shows, free text, renames, "inactive" reports,
 * duplicates, links that can't be checked, values a person or the audit already rejected,
 * answers that once differed from the profile, and answers students disagree on wait for a
 * person. Every automatic accept is logged in editorial_decision under AUTO_ACCEPT.actor
 * and can be undone like any other claim (`hci reject-value`).
 */

export const AUTO_ACCEPT = { actor: "auto:submissions", version: "1" } as const;

/** Fields an answer may fill on its own: structured values the parsers read deterministically. */
export const AUTO_FIELDS: ReadonlySet<string> = new Set([
  "club.join_mode",
  "club.member_count",
  "club.dues",
  "club.hours_per_week",
  "club.freshmen_eligible",
  "club.recruiting_seasons",
  "cycle.deadline",
  "club.link",
]);

/** Link kinds whose page we can fetch and check; social accounts are never fetched (§21). */
const CHECKED_LINK_KINDS: ReadonlySet<string> = new Set(["website", "application_form", "application_page"]);
const APPLICATION_KINDS = ["application_form", "application_page"];
const DAY = 86_400_000;
/** Kept in a proposal's note once it differed from the profile, so it never goes live by itself. */
export const DIFFERED_NOTE = "differed from what the profile showed";

export interface AutoProposal {
  fieldKey: string;
  value: unknown;
  termKey: string | null;
  parseNote: string | null;
}

/** Why an answer can't go live without a person, judged on the answer alone; null when it may. PURE. */
export function autoBlocker(p: AutoProposal, submittedAt: Date): string | null {
  if (!AUTO_FIELDS.has(p.fieldKey)) return "free text or a change to the club itself";
  if (p.value === null || p.value === undefined) return "the answer couldn't be read";
  // Once it disagreed with a value from a real source, a person decides, even after that value goes.
  if (p.parseNote?.includes(DIFFERED_NOTE)) return `it ${DIFFERED_NOTE}`;
  if (p.fieldKey === "club.freshmen_eligible" && p.parseNote) return "read from the wording, not a plain yes or no";
  if (p.fieldKey === "cycle.deadline") {
    if (!p.termKey) return "no term";
    const v = p.value as DateValue;
    if (v.parseConfidence === "low") return "the date is unclear";
    const at = Date.parse(v.precision === "date" ? `${v.at}T12:00:00Z` : v.at);
    if (!Number.isFinite(at) || Math.abs(at - submittedAt.getTime()) > 366 * DAY)
      return "the date is more than a year from when it was sent";
  }
  if (p.fieldKey === "club.link") {
    const kind = (p.value as LinkValue).kind;
    if (!CHECKED_LINK_KINDS.has(kind)) return `${kind} links aren't fetched, so they can't be checked`;
  }
  return null;
}

const linkGroup = (kind: string) =>
  kind === "website" ? ["website"] : kind.startsWith("application_") ? APPLICATION_KINDS : [kind];

/** The values a profile shows that an answer for `value` would sit beside (same link group). */
function shownBeside(fieldKey: string, value: unknown, before: ResolvedField): unknown[] {
  if (fieldKey === "club.link") {
    const group = linkGroup((value as LinkValue).kind);
    return before.values.map((v) => v.value as LinkValue).filter((v) => group.includes(v.kind));
  }
  return getField(fieldKey as FieldKey).cardinality === "multi"
    ? before.values.map((v) => v.value)
    : before.current
      ? [before.current.value]
      : [];
}

/** Same value, compared by what the registry normalizes ("spring, fall" = "fall, spring"). PURE. */
function sameValue(fieldKey: string, a: unknown, b: unknown): boolean {
  if (fieldKey === "club.link") {
    const [x, y] = [a as LinkValue, b as LinkValue];
    return x.kind === y.kind && normalizeUrl(x.url) === normalizeUrl(y.url);
  }
  const norm = getField(fieldKey as FieldKey).normalize;
  try {
    return stableStringify(norm(a)) === stableStringify(norm(b));
  } catch {
    return stableStringify(a) === stableStringify(b);
  }
}

/**
 * Does the answer fill a blank ("blank"), repeat what the profile shows ("same"), or sit
 * where the profile already shows something else ("taken")? PURE.
 */
export function blankState(fieldKey: string, value: unknown, before: ResolvedField): "blank" | "same" | "taken" {
  const shown = shownBeside(fieldKey, value, before);
  if (!shown.length) return "blank";
  return shown.some((v) => sameValue(fieldKey, v, value)) ? "same" : "taken";
}

/**
 * The profile's joining facts come from more than the field itself (class lists, the College
 * directory's "No Comping Requirement" flag, the quotes behind join modes; ADR 0041). An
 * answer about joining fills a blank only when those facts say nothing yet. PURE.
 */
export function joiningState(fieldKey: string, value: unknown, joining: Joining | null): "blank" | "same" | "taken" {
  if (!joining) return "blank";
  if (fieldKey === "club.freshmen_eligible") {
    if (joining.conflicts.includes("firstYears")) return "taken";
    if (joining.firstYears === null) return "blank";
    return joining.firstYears === value ? "same" : "taken";
  }
  if (fieldKey === "club.join_mode") {
    if (joining.general.includes(value as Joining["general"][number])) return "same";
    const known = joining.access !== null || joining.comp !== null || joining.general.length || joining.roles.length;
    return known ? "taken" : "blank";
  }
  return "blank";
}

/** Group key for answers about the same thing; two different values in one group disagree. */
function topicKey(clubId: string, p: AutoProposal): string {
  const kind =
    p.fieldKey === "club.link" && p.value
      ? (p.value as LinkValue).kind === "website"
        ? "website"
        : "application"
      : "";
  return [clubId, p.fieldKey, kind, p.termKey ?? ""].join("|");
}

/** The active club a submission's club now is (merges followed); null when it is hidden. */
async function survivorOf(db: Queryable, clubId: string): Promise<{ id: string; slug: string } | null> {
  let id: string | null = clubId;
  for (let hops = 0; id && hops < 10; hops++) {
    const [c] = await db
      .select({
        id: schema.club.id,
        slug: schema.club.slug,
        state: schema.club.recordState,
        into: schema.club.mergedIntoClubId,
      })
      .from(schema.club)
      .where(eq(schema.club.id, id));
    if (!c) return null;
    if (c.state === "active") return { id: c.id, slug: c.slug };
    id = c.state === "merged" ? c.into : null;
  }
  return null;
}

const sameLinkPlace = (a: string, b: string) => {
  const [ka, kb] = [siteKey(a), siteKey(b)];
  return ka !== null && kb !== null ? ka === kb : normalizeUrl(a) === normalizeUrl(b);
};

/**
 * Was this value turned down before, by a person or the audit: a rejected claim of it on the
 * club (a website: any rejected link to the same site), or a rejected answer with it? Then a
 * student sending it again must not bring it back on its own.
 */
async function turnedDownBefore(
  db: Queryable,
  input: { family: string[]; fieldKey: FieldKey; value: unknown; normalized: unknown; submissionPayload: unknown },
): Promise<boolean> {
  const rejected = await db
    .select({ value: schema.claim.value, normalized: schema.claim.normalizedValue })
    .from(schema.claim)
    .where(
      and(
        inArray(schema.claim.clubId, input.family),
        eq(schema.claim.fieldKey, input.fieldKey),
        eq(schema.claim.status, "rejected"),
      ),
    );
  const want = stableStringify(input.normalized);
  if (
    rejected.some((r) =>
      input.fieldKey === "club.link"
        ? (r.value as LinkValue).kind === (input.value as LinkValue).kind ||
          linkGroup((input.value as LinkValue).kind).includes((r.value as LinkValue).kind)
          ? sameLinkPlace((r.value as LinkValue).url, (input.value as LinkValue).url)
          : false
        : stableStringify(r.normalized) === want,
    )
  )
    return true;
  const refused = await db
    .select({ value: schema.submissionProposal.value })
    .from(schema.submissionProposal)
    .innerJoin(schema.studentSubmission, eq(schema.studentSubmission.id, schema.submissionProposal.submissionId))
    .where(
      and(
        inArray(schema.studentSubmission.clubId, input.family),
        eq(schema.submissionProposal.fieldKey, input.fieldKey),
        eq(schema.submissionProposal.status, "rejected"),
      ),
    );
  if (refused.some((r) => r.value !== null && sameValue(input.fieldKey, r.value, input.value))) return true;
  const twin = (input.submissionPayload as { duplicateOf?: string } | null)?.duplicateOf;
  if (twin) {
    const [t] = await db
      .select({ status: schema.studentSubmission.status })
      .from(schema.studentSubmission)
      .where(eq(schema.studentSubmission.id, twin));
    if (t && (t.status === "rejected" || t.status === "spam")) return true;
  }
  return false;
}

/** Does the club have a current round's application link (which the profile features)? */
async function hasRoundApplicationUrl(db: Queryable, family: string[]): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.claim.id })
    .from(schema.claim)
    .where(
      and(
        inArray(schema.claim.clubId, family),
        eq(schema.claim.fieldKey, "cycle.application_url"),
        eq(schema.claim.status, "active"),
      ),
    )
    .limit(1);
  return Boolean(row);
}

async function clubNames(db: Queryable, clubId: string): Promise<ClubNames & { slug: string }> {
  const [c] = await db
    .select({ slug: schema.club.slug, name: schema.club.canonicalName, acronym: schema.club.acronym })
    .from(schema.club)
    .where(eq(schema.club.id, clubId));
  if (!c) throw new Error(`no club ${clubId}`);
  const aliases = await db
    .select({ alias: schema.clubAlias.alias })
    .from(schema.clubAlias)
    .where(eq(schema.clubAlias.clubId, clubId));
  return {
    slug: c.slug,
    name: c.name,
    acronym: c.acronym,
    aliases: aliases.map((a) => a.alias),
    sport: c.slug.endsWith("-club-sport"),
  };
}

type LinkCheck = { ok: true; quote: string; page: Extract<FetchedPage, { ok: true }> } | { ok: false; reason: string };

/**
 * A submitted website or application link goes live only when its own page is the club's:
 * a website's home page must name the club (`siteIdentity`, the finder's rule) on a host no
 * other club uses, before and after redirects; a form's title must name it and the form must
 * still take responses; an application page must sit on the club's own site.
 */
async function checkLink(
  db: Queryable,
  input: { clubId: string; link: LinkValue; fetcher: SourceFetcher; store: SnapshotStore },
): Promise<LinkCheck> {
  const { link, clubId } = input;
  const sites = await db
    .select({ clubId: schema.clubLink.clubId, url: schema.clubLink.url })
    .from(schema.clubLink)
    .where(and(eq(schema.clubLink.kind, "website"), ne(schema.clubLink.status, "rejected")));
  const keyOf = (url: string) => siteKey(url);
  const otherClubsSite = (url: string) => {
    const key = keyOf(url);
    return key !== null && sites.some((s) => s.clubId !== clubId && keyOf(s.url) === key);
  };
  if (link.kind === "website") {
    if (excludedSiteHost(link.url)) return { ok: false, reason: "that host is never a club's own site" };
    if (otherClubsSite(link.url)) return { ok: false, reason: "another club already uses that site" };
  }
  const names = await clubNames(db, clubId);
  const page = await fetchSubmittedPage(db, { url: link.url, clubId, fetcher: input.fetcher, store: input.store });
  if (!page.ok) return { ok: false, reason: `couldn't read the page (${page.check.reason})` };
  const { doc } = page;
  if (link.kind === "website") {
    // Redirects (a.org → b.org) count as the final site, as in the finder.
    if (excludedSiteHost(page.finalUrl))
      return { ok: false, reason: "it redirects to a host that is never a club's site" };
    if (otherClubsSite(page.finalUrl)) return { ok: false, reason: "it redirects to another club's site" };
    const quote = siteIdentity(doc, names);
    return quote ? { ok: true, quote, page } : { ok: false, reason: "the page doesn't name the club" };
  }
  if (link.kind === "application_form") {
    if (/\/closedform\b/.test(page.finalUrl) || CLOSED_FORM_TEXT.test(page.fullText))
      return { ok: false, reason: "the form is closed" };
    const title = [doc.title, doc.h1, doc.ogTitle]
      .filter((h): h is string => Boolean(h))
      .find((h) => headingNamesClub(h, names, doc.text) || titleNamesClub(h, names));
    return title ? { ok: true, quote: title, page } : { ok: false, reason: "the form's title doesn't name the club" };
  }
  // An application page on the club's own site (a host only the club uses).
  const pageKey = keyOf(page.finalUrl);
  const onOwnSite = pageKey !== null && sites.some((s) => s.clubId === clubId && keyOf(s.url) === pageKey);
  return onOwnSite
    ? { ok: true, quote: doc.title ?? doc.url, page }
    : { ok: false, reason: "the page isn't on the club's own site" };
}

export interface AutoDecision {
  submissionId: string;
  slug: string | null;
  fieldKey: string;
  value: unknown;
  /** accepted: now on the profile; waiting: needs a person, with why. */
  outcome: "accepted" | "waiting";
  reason: string;
}

/**
 * Accept every pending answer that only fills a blank (see the module comment). With
 * `dryRun`, decides without writing or fetching (links report "if its page checks out").
 * One answer that fails never stops the others: it waits, with the error as its reason.
 */
export async function autoAcceptSubmissions(
  db: Db,
  opts: { now: Date; fetcher: SourceFetcher; store: SnapshotStore; dryRun?: boolean },
): Promise<AutoDecision[]> {
  const subs = await db
    .select()
    .from(schema.studentSubmission)
    .where(eq(schema.studentSubmission.status, "pending"))
    .orderBy(asc(schema.studentSubmission.createdAt));
  const proposals = subs.length
    ? await db
        .select()
        .from(schema.submissionProposal)
        .where(
          and(
            inArray(
              schema.submissionProposal.submissionId,
              subs.map((s) => s.id),
            ),
            eq(schema.submissionProposal.status, "pending"),
          ),
        )
        .orderBy(asc(schema.submissionProposal.position))
    : [];
  const submittedAtOf = (s: (typeof subs)[number]) =>
    parseFormTimestamp((s.payload as { submittedAt?: string }).submittedAt ?? null) ?? s.createdAt;
  // Each submission's club as it is now: merges followed, hidden clubs dropped.
  const clubOf = new Map<string, { id: string; slug: string } | null>();
  for (const id of new Set(subs.flatMap((s) => (s.clubId ? [s.clubId] : [])))) clubOf.set(id, await survivorOf(db, id));
  // Students who disagree about the same thing: none of their answers goes live on its own.
  const valuesByTopic = new Map<string, Set<string>>();
  for (const p of proposals) {
    const s = subs.find((x) => x.id === p.submissionId);
    const club = s?.clubId ? clubOf.get(s.clubId) : null;
    if (!club || p.value === null) continue;
    const k = topicKey(club.id, p);
    const v = p.fieldKey === "club.link" ? (normalizeUrl((p.value as LinkValue).url) ?? "") : stableStringify(p.value);
    valuesByTopic.set(k, (valuesByTopic.get(k) ?? new Set()).add(v));
  }

  const out: AutoDecision[] = [];
  for (const s of [...subs].sort((a, b) => submittedAtOf(a).getTime() - submittedAtOf(b).getTime())) {
    const mine = proposals.filter((p) => p.submissionId === s.id);
    const club = s.clubId ? (clubOf.get(s.clubId) ?? null) : null;
    const slug = club?.slug ?? null;
    const wait = (fieldKey: string, value: unknown, reason: string) =>
      out.push({ submissionId: s.id, slug, fieldKey, value, outcome: "waiting", reason });
    if (!club) {
      const reason = s.clubId ? "the club is hidden" : "no club matched";
      for (const p of mine) wait(p.fieldKey, p.value, reason);
      if (!mine.length) wait("(message)", null, reason);
      continue;
    }
    if (!mine.length) {
      wait("(message)", null, "no template answers; read the message");
      continue;
    }
    // A club merged since the import: point the submission at the survivor (audited).
    if (club.id !== s.clubId && !opts.dryRun)
      await matchSubmission(db, { submissionId: s.id, slug: club.slug, actor: AUTO_ACCEPT.actor, now: opts.now });
    const clubId = club.id;
    const family = await clubFamily(db, clubId);
    const submittedAt = submittedAtOf(s);
    for (const p of mine) {
      try {
        const blocked = autoBlocker(p, submittedAt);
        if (blocked) {
          wait(p.fieldKey, p.value, blocked);
          continue;
        }
        if ((valuesByTopic.get(topicKey(clubId, p))?.size ?? 0) > 1) {
          wait(p.fieldKey, p.value, "students sent different answers");
          continue;
        }
        const fieldKey = p.fieldKey as FieldKey;
        const parsed = parseFieldValue(fieldKey, p.value);
        if (!parsed.ok) {
          wait(p.fieldKey, p.value, `not a valid value (${parsed.error})`);
          continue;
        }
        if (
          await turnedDownBefore(db, {
            family,
            fieldKey,
            value: parsed.value,
            normalized: parsed.normalized,
            submissionPayload: s.payload,
          })
        ) {
          wait(p.fieldKey, p.value, "a person or the audit rejected this value before");
          continue;
        }
        const { preview } = await previewCommunityValue(db, {
          clubId,
          fieldKey,
          value: parsed.value,
          normalized: parsed.normalized,
          termKey: p.termKey,
          submittedAt,
          now: opts.now,
        });
        let state = blankState(fieldKey, parsed.value, preview.before);
        if (state !== "taken" && (fieldKey === "club.join_mode" || fieldKey === "club.freshmen_eligible")) {
          const [row] = await db
            .select({ joining: schema.club.joining })
            .from(schema.club)
            .where(eq(schema.club.id, clubId));
          const j = joiningState(fieldKey, parsed.value, (row?.joining as Joining | null) ?? null);
          if (j === "taken") state = "taken";
          else if (state === "blank" && j === "same") state = "same";
        }
        if (
          state === "blank" &&
          fieldKey === "club.link" &&
          (parsed.value as LinkValue).kind !== "website" &&
          (await hasRoundApplicationUrl(db, family))
        )
          state = "taken";
        if (state === "taken") {
          if (!opts.dryRun)
            await db
              .update(schema.submissionProposal)
              .set({ parseNote: p.parseNote ? `${p.parseNote}; ${DIFFERED_NOTE}` : DIFFERED_NOTE })
              .where(eq(schema.submissionProposal.id, p.id));
          wait(p.fieldKey, p.value, "the profile already shows something else");
          continue;
        }
        let link: LinkCheck | null = null;
        if (fieldKey === "club.link" && state === "blank") {
          if (opts.dryRun) {
            out.push({
              submissionId: s.id,
              slug,
              fieldKey,
              value: p.value,
              outcome: "accepted",
              reason: "fills a blank, if its page checks out",
            });
            continue;
          }
          link = await checkLink(db, {
            clubId,
            link: parsed.value as LinkValue,
            fetcher: opts.fetcher,
            store: opts.store,
          });
          if (!link.ok) {
            wait(p.fieldKey, p.value, link.reason);
            continue;
          }
        }
        const reason = state === "blank" ? "filled a blank" : "agrees with what the profile shows";
        if (opts.dryRun) {
          out.push({ submissionId: s.id, slug, fieldKey, value: p.value, outcome: "accepted", reason });
          continue;
        }
        await acceptProposal(db, {
          submissionId: s.id,
          selector: String(p.position),
          reason: `auto-${AUTO_ACCEPT.version}: ${reason}`,
          actor: AUTO_ACCEPT.actor,
          now: opts.now,
          fetcher: opts.fetcher,
          store: opts.store,
        });
        // A website whose home page names the club also gets the finder's identity evidence,
        // so the resolver treats it as probable and enrichment crawls it.
        if (link?.ok && (parsed.value as LinkValue).kind === "website")
          await upsertClaim(
            db,
            { clubId, fieldKey: "club.link", value: parsed.value, assertionKind: "stated" },
            {
              sourceId: link.page.base.sourceId,
              sourceType: link.page.base.sourceType,
              snapshotId: link.page.base.snapshotId,
              ingestionRunId: null,
              observedAt: link.page.fetchedAt,
              quote: link.quote,
              locator: { url: link.page.doc.url, signal: "page title names the club", submission: s.id },
              extractionMethod: "html_parse",
              extractorName: SITE_IDENTITY_EXTRACTOR,
              extractorVersion: `submission-auto-${AUTO_ACCEPT.version}`,
              isDirect: true,
            },
          );
        out.push({ submissionId: s.id, slug, fieldKey, value: p.value, outcome: "accepted", reason });
      } catch (e) {
        wait(
          p.fieldKey,
          p.value,
          e instanceof SubmissionReviewError ? e.message : `error: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  }
  return out;
}

/**
 * The form's responses as CSV, from the Apps Script feed (scripts/google-form.gs `doGet`).
 * The URL carries the feed's key, so it is never logged.
 */
export async function fetchResponsesFeed(
  url: string,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<string> {
  if (!/^https:\/\//i.test(url)) throw new Error("SUBMISSIONS_FEED_URL must be an https:// link");
  const res = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`responses feed: HTTP ${res.status}`);
  if (text.trim() === "forbidden") throw new Error("the responses feed refused the key in SUBMISSIONS_FEED_URL");
  if (!/^"?Timestamp"?,/.test(text.trimStart()))
    throw new Error(
      'the responses feed didn\'t return CSV (is the web app deployed with "Who has access: Anyone"? see docs/contributions.md)',
    );
  return text;
}

/** Pull the feed, import new responses, then auto-accept (unless `auto` is false). */
export async function pullSubmissions(
  db: Db,
  opts: {
    feedUrl: string;
    now: Date;
    fetcher: SourceFetcher;
    store: SnapshotStore;
    auto: boolean;
    dryRun?: boolean;
    fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  },
): Promise<{ imported: ImportResult; decisions: AutoDecision[] }> {
  const csv = await fetchResponsesFeed(opts.feedUrl, opts.fetchImpl);
  const imported = await importSubmissions(db, csv, { now: opts.now, ...(opts.dryRun ? { dryRun: true } : {}) });
  const decisions = opts.auto
    ? await autoAcceptSubmissions(db, {
        now: opts.now,
        fetcher: opts.fetcher,
        store: opts.store,
        ...(opts.dryRun ? { dryRun: true } : {}),
      })
    : [];
  return { imported, decisions };
}
