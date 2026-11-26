import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { ResolvedField } from "@hci/core";
import {
  createClub,
  mergeClubs,
  resolveClubs,
  schema,
  seedTaxonomy,
  upsertClaim,
  upsertSource,
  type Db,
} from "@hci/db";
import { createTestDb } from "@hci/db/testing";
import { MemorySnapshotStore } from "../src/snapshots/store";
import {
  AUTO_ACCEPT,
  autoAcceptSubmissions,
  autoBlocker,
  blankState,
  DIFFERED_NOTE,
  fetchResponsesFeed,
  joiningState,
  pullSubmissions,
  type AutoDecision,
} from "../src/stages/submissions-auto";
import { listSubmissions, rejectProposal } from "../src/stages/submissions";
import type { FetchResult, SourceFetcher } from "../src/types";

const NOW = new Date("2026-10-28T16:00:00Z");
const SENT = new Date("2026-10-27T14:00:00Z");
const cell = (v: string) => `"${v.replace(/"/g, '""')}"`;
/** The Apps Script feed's CSV: every cell quoted, Timestamp first, the form's question titles. */
const feed = (...rows: [string, string, string, string, string?][]) =>
  [
    ["Timestamp", "Which club?", "What kind of update?", "Details", "Link where you saw it (optional)"],
    ...rows.map(([t, club, kind, details, link]) => [t, club, kind, details, link ?? ""]),
  ]
    .map((r) => r.map(cell).join(","))
    .join("\r\n");

class PageFetcher implements SourceFetcher {
  requests: string[] = [];
  constructor(
    private readonly pages: Record<string, string>,
    /** Where a URL redirects (the final URL's page is served). */
    private readonly redirects: Record<string, string> = {},
  ) {}
  async fetch(c: { url: string }): Promise<FetchResult> {
    this.requests.push(c.url);
    const finalUrl = this.redirects[c.url] ?? c.url;
    const html = this.pages[finalUrl];
    return {
      status: html ? "ok" : "http_error",
      requestedUrl: c.url,
      finalUrl,
      httpStatus: html ? 200 : 404,
      contentType: "text/html",
      etag: null,
      lastModified: null,
      body: html ? new TextEncoder().encode(html) : null,
      fetchedAt: NOW,
      attempts: 1,
      durationMs: 1,
      error: html ? null : "not found",
      method: "fixture",
    };
  }
}

const field = (over: Partial<ResolvedField> = {}): ResolvedField => ({
  fieldKey: "x",
  current: null,
  values: [],
  alternatives: [],
  conflict: false,
  ...over,
});
const shown = (value: unknown) => ({ value }) as ResolvedField["values"][number];

describe("what may go live without a person", () => {
  const p = (fieldKey: string, value: unknown, extra: { termKey?: string; parseNote?: string } = {}) => ({
    fieldKey,
    value,
    termKey: extra.termKey ?? null,
    parseNote: extra.parseNote ?? null,
  });

  it("takes structured answers and holds free text, renames, reports and unreadable answers", () => {
    expect(autoBlocker(p("club.dues", { hasDues: false }), SENT)).toBeNull();
    expect(autoBlocker(p("club.member_count", { kind: "exact", count: 30 }), SENT)).toBeNull();
    expect(autoBlocker(p("club.short_description", "We play poker."), SENT)).toMatch(/free text/);
    expect(autoBlocker(p("club.name", "New Name"), SENT)).toMatch(/free text/);
    expect(autoBlocker(p("club.activity_status", "possibly_dormant"), SENT)).toMatch(/free text/);
    expect(autoBlocker(p("duplicate_of", "harvard-x"), SENT)).toMatch(/free text/);
    expect(autoBlocker(p("club.hours_per_week", null), SENT)).toMatch(/couldn't be read/);
    expect(autoBlocker(p("club.freshmen_eligible", true, { parseNote: "read from wording; confirm" }), SENT)).toMatch(
      /wording/,
    );
  });

  it("needs a term and a near, clear date for deadlines", () => {
    const d = (at: string, parseConfidence = "high") => ({ at, precision: "date", parseConfidence });
    expect(autoBlocker(p("cycle.deadline", d("2026-11-05"), { termKey: "2026-fall" }), SENT)).toBeNull();
    expect(autoBlocker(p("cycle.deadline", d("2026-11-05")), SENT)).toMatch(/no term/);
    expect(autoBlocker(p("cycle.deadline", d("2026-11-05", "low"), { termKey: "2026-fall" }), SENT)).toMatch(/unclear/);
    expect(autoBlocker(p("cycle.deadline", d("2028-02-01"), { termKey: "2028-spring" }), SENT)).toMatch(/a year/);
  });

  it("checks only links whose page we can fetch", () => {
    const link = (kind: string) => p("club.link", { kind, url: "https://x.test/" });
    expect(autoBlocker(link("website"), SENT)).toBeNull();
    expect(autoBlocker(link("application_form"), SENT)).toBeNull();
    expect(autoBlocker(link("instagram"), SENT)).toMatch(/aren't fetched/);
  });

  it("never lets an answer that once differed from the profile go live by itself", () => {
    expect(autoBlocker(p("club.dues", { hasDues: false }, { parseNote: DIFFERED_NOTE }), SENT)).toMatch(/differed/);
  });

  it("reads the profile's derived joining facts, not only the field", () => {
    const j = (over: object) =>
      ({
        version: "joining-v7",
        access: null,
        general: [],
        roles: [],
        noCuts: false,
        comp: null,
        firstYears: null,
        dues: null,
        noExperience: null,
        conflicts: [],
        basis: {},
        ...over,
      }) as unknown as Parameters<typeof joiningState>[2];
    expect(joiningState("club.join_mode", "comp", null)).toBe("blank");
    expect(joiningState("club.join_mode", "comp", j({}))).toBe("blank");
    // The College directory's "No Comping Requirement" flag: a comp answer contradicts it.
    expect(joiningState("club.join_mode", "comp", j({ comp: false }))).toBe("taken");
    expect(joiningState("club.join_mode", "comp", j({ access: "process", general: ["comp"], comp: true }))).toBe(
      "same",
    );
    expect(joiningState("club.join_mode", "open", j({ roles: [{ mode: "audition", role: "board" }] }))).toBe("taken");
    // First-years from a class list ("sophomores and juniors"): a yes contradicts it.
    expect(joiningState("club.freshmen_eligible", true, j({ firstYears: false }))).toBe("taken");
    expect(joiningState("club.freshmen_eligible", true, j({ firstYears: true }))).toBe("same");
    expect(joiningState("club.freshmen_eligible", true, j({ conflicts: ["firstYears"] }))).toBe("taken");
  });

  it("fills blanks, repeats what is shown, and never replaces it", () => {
    expect(blankState("club.dues", { hasDues: false }, field())).toBe("blank");
    expect(blankState("club.dues", { hasDues: false }, field({ current: shown({ hasDues: false }) }))).toBe("same");
    expect(blankState("club.dues", { hasDues: false }, field({ current: shown({ hasDues: true }) }))).toBe("taken");
    // Compared by what the registry normalizes: the same seasons in another order are the same.
    expect(
      blankState("club.recruiting_seasons", ["spring", "fall"], field({ current: shown(["fall", "spring"]) })),
    ).toBe("same");
    // Join modes: a club shown as comping isn't "blank" for an application.
    expect(blankState("club.join_mode", "application", field({ values: [shown("comp")] }))).toBe("taken");
    // Links are compared within their group: an Instagram link doesn't fill the website's place.
    const ig = shown({ kind: "instagram", url: "https://www.instagram.com/x/" });
    const site = { kind: "website", url: "https://poker.test/" };
    expect(blankState("club.link", site, field({ values: [ig] }))).toBe("blank");
    expect(
      blankState("club.link", site, field({ values: [ig, shown({ kind: "website", url: "https://poker.test" })] })),
    ).toBe("same");
    expect(
      blankState("club.link", site, field({ values: [shown({ kind: "website", url: "https://other.test/" })] })),
    ).toBe("taken");
  });
});

describe("the responses feed", () => {
  const respond = (status: number, body: string) => async () => new Response(body, { status });

  it("returns the CSV and refuses anything else", async () => {
    const csv = feed(["10/27/2026 10:00:00", "x", "Dues", "Dues: none"]);
    await expect(fetchResponsesFeed("https://script.test/exec?key=k", respond(200, csv))).resolves.toBe(csv);
    await expect(fetchResponsesFeed("https://script.test/exec?key=k", respond(200, "forbidden"))).rejects.toThrow(
      /refused the key/,
    );
    await expect(
      fetchResponsesFeed("https://script.test/exec?key=k", respond(200, "<html>Sign in</html>")),
    ).rejects.toThrow(/didn't return CSV/);
    await expect(fetchResponsesFeed("https://script.test/exec?key=k", respond(500, "err"))).rejects.toThrow(/HTTP 500/);
    await expect(fetchResponsesFeed("http://script.test/exec", respond(200, csv))).rejects.toThrow(/https/);
  });
});

describe("automatic intake", () => {
  let db: Db;
  let close: () => Promise<void>;
  let poker: { id: string; slug: string };
  let chess: { id: string; slug: string };
  const store = new MemorySnapshotStore();
  const fetcher = new PageFetcher({
    "https://pokerclub.test":
      "<html><head><title>Harvard Test Poker Club</title></head><body><h1>Harvard Test Poker Club</h1><p>Poker at Harvard.</p></body></html>",
    "https://chess-impostor.test":
      "<html><head><title>Best Chess Sets</title></head><body><p>Buy chess sets. Harvard Square store.</p></body></html>",
  });
  const fields = async (clubId: string) => {
    const [c] = await db.select({ fields: schema.club.fields }).from(schema.club).where(eq(schema.club.id, clubId));
    return c?.fields as Record<string, { current?: { value: unknown }; values?: { value: unknown }[] }>;
  };
  let first: AutoDecision[];

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    await seedTaxonomy(db);
    poker = await createClub(db, { name: "Harvard Test Poker Club", slug: "harvard-test-poker" });
    chess = await createClub(db, { name: "Harvard Test Chess Club", slug: "harvard-test-chess" });
    // The poker club's own site says dues are $20 (tier 2).
    const site = await upsertSource(db, {
      url: "https://poker.test/",
      sourceType: "club_website",
      ownerClubId: poker.id,
    });
    await upsertClaim(
      db,
      { clubId: poker.id, fieldKey: "club.dues", value: { hasDues: true, amountUsd: 20 }, assertionKind: "stated" },
      {
        sourceId: site,
        sourceType: "club_website",
        snapshotId: null,
        ingestionRunId: null,
        observedAt: new Date("2026-09-01T12:00:00Z"),
        quote: "Dues are $20.",
        extractionMethod: "manual",
        extractorName: "test",
        extractorVersion: "1",
        isDirect: true,
      },
    );
    await resolveClubs(db, { now: NOW });

    const csv = feed(
      [
        "10/27/2026 10:00:00",
        "Harvard Test Poker Club [harvard-test-poker]",
        "Number of members",
        "Number of members: 30",
      ],
      ["10/27/2026 10:01:00", "harvard-test-poker", "Dues", "Dues (amount and how often, or none): $50 a semester"],
      ["10/27/2026 10:02:00", "harvard-test-poker", "Time commitment", "Hours per week as a member: 2-3"],
      ["10/27/2026 10:03:00", "harvard-test-poker", "Website", "Website: pokerclub.test"],
      [
        "10/27/2026 10:04:00",
        "harvard-test-poker",
        "Instagram or other social account",
        "Instagram: @harvardtestpoker",
      ],
      [
        "10/27/2026 10:05:00",
        "harvard-test-poker",
        "Add missing info about a club",
        "What the club does: We play poker every week.",
      ],
      [
        "10/27/2026 10:06:00",
        "Harvard Test Chess Club [harvard-test-chess]",
        "Website",
        "Website: chess-impostor.test",
      ],
      // Two students disagree about when chess recruits.
      ["10/27/2026 10:07:00", "harvard-test-chess", "I run this club", "Usually recruits: fall"],
      ["10/27/2026 10:08:00", "harvard-test-chess", "I run this club", "Usually recruits: spring"],
      ["10/27/2026 10:09:00", "Some Club We Don't Have", "Dues", "Dues: none"],
      // A second student confirms the member count the first one sent.
      ["10/27/2026 10:10:00", "harvard-test-poker", "Number of members", "Number of members: 30"],
    );
    const r = await pullSubmissions(db, {
      feedUrl: "https://script.test/exec?key=k",
      now: NOW,
      fetcher,
      store,
      auto: true,
      fetchImpl: async () => new Response(csv),
    });
    first = r.decisions;
  });
  afterAll(async () => close());

  const decision = (slug: string | null, fieldKey: string) =>
    first.filter((d) => d.slug === slug && d.fieldKey === fieldKey);

  it("puts answers that fill a blank on the profile", async () => {
    expect(decision("harvard-test-poker", "club.member_count")).toMatchObject([
      { outcome: "accepted", reason: "filled a blank" },
      { outcome: "accepted", reason: "agrees with what the profile shows" },
    ]);
    expect(decision("harvard-test-poker", "club.hours_per_week")).toMatchObject([{ outcome: "accepted" }]);
    const f = await fields(poker.id);
    expect(f["club.member_count"]?.current?.value).toEqual({ kind: "exact", count: 30 });
    expect(f["club.hours_per_week"]?.current?.value).toMatchObject({ min: 2, max: 3 });
  });

  it("checks a submitted website's own page and adds the finder's identity evidence", async () => {
    expect(
      decision("harvard-test-poker", "club.link").find((d) => (d.value as { kind: string }).kind === "website"),
    ).toMatchObject({
      outcome: "accepted",
    });
    expect(fetcher.requests).toContain("https://pokerclub.test");
    const links = (await fields(poker.id))["club.link"]?.values?.map((v) => v.value);
    expect(links).toContainEqual(expect.objectContaining({ kind: "website", url: "https://pokerclub.test" }));
    const stated = await db
      .select({ id: schema.claim.id })
      .from(schema.claim)
      .where(
        and(
          eq(schema.claim.clubId, poker.id),
          eq(schema.claim.fieldKey, "club.link"),
          eq(schema.claim.assertionKind, "stated"),
        ),
      );
    expect(stated).toHaveLength(1);
  });

  it("leaves the rest for a person, with the reason", async () => {
    // The club's own site says $20: a student's $50 never replaces it on its own.
    expect(decision("harvard-test-poker", "club.dues")).toMatchObject([
      { outcome: "waiting", reason: "the profile already shows something else" },
    ]);
    expect((await fields(poker.id))["club.dues"]?.current?.value).toMatchObject({ amountUsd: 20 });
    expect(decision("harvard-test-poker", "club.short_description")).toMatchObject([
      { outcome: "waiting", reason: expect.stringMatching(/free text/) },
    ]);
    expect(
      decision("harvard-test-poker", "club.link").find((d) => (d.value as { kind: string }).kind === "instagram"),
    ).toMatchObject({ outcome: "waiting" });
    expect(decision("harvard-test-chess", "club.link")).toMatchObject([
      { outcome: "waiting", reason: "the page doesn't name the club" },
    ]);
    expect(decision("harvard-test-chess", "club.recruiting_seasons")).toMatchObject([
      { outcome: "waiting", reason: "students sent different answers" },
      { outcome: "waiting", reason: "students sent different answers" },
    ]);
    expect(first.filter((d) => d.slug === null)).toMatchObject([{ outcome: "waiting", reason: "no club matched" }]);
    expect((await fields(chess.id))["club.link"]?.values ?? []).toHaveLength(0);
  });

  it("logs every automatic accept under its own actor", async () => {
    const logged = await db
      .select({ actor: schema.editorialDecision.actor, reason: schema.editorialDecision.reason })
      .from(schema.editorialDecision)
      .where(eq(schema.editorialDecision.action, "submission_field_accepted"));
    expect(logged.length).toBe(first.filter((d) => d.outcome === "accepted").length);
    expect(logged.every((l) => l.actor === AUTO_ACCEPT.actor && /^auto-1: /.test(l.reason ?? ""))).toBe(true);
  });

  it("is idempotent: a second pass accepts nothing new and keeps the queue", async () => {
    const again = await autoAcceptSubmissions(db, { now: NOW, fetcher, store });
    expect(again.filter((d) => d.outcome === "accepted")).toEqual([]);
    expect(again.length).toBe(first.filter((d) => d.outcome === "waiting").length);
    const pending = await listSubmissions(db, { status: "pending" });
    expect(pending.length).toBeGreaterThan(0);
  });

  it("a dry run writes nothing", async () => {
    const before = await db.select({ id: schema.claim.id }).from(schema.claim);
    await autoAcceptSubmissions(db, { now: NOW, fetcher, store, dryRun: true });
    expect(await db.select({ id: schema.claim.id }).from(schema.claim)).toHaveLength(before.length);
  });
});

describe("automatic intake safeguards", () => {
  let db: Db;
  let close: () => Promise<void>;
  const clubs: Record<string, { id: string; slug: string }> = {};
  const store = new MemorySnapshotStore();
  const FORM = (id: string) => `https://docs.google.com/forms/d/e/${id}/viewform`;
  const page = (title: string, body = "") =>
    `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>${body}</p></body></html>`;
  const fetcher = new PageFetcher(
    {
      [FORM("film")]: page("Harvard Test Film Society Application", "Tell us about a film you love."),
      [FORM("sailing")]: page("Harvard Test Sailing Club Interest Form", "This form is no longer accepting responses."),
      "https://docs.google.com/forms/d/e/ski/closedform": page("Harvard Test Ski Club Tryouts"),
      "https://apply.elsewhere.test/glee": page("Harvard Test Glee Club Auditions"),
    },
    { [FORM("ski")]: "https://docs.google.com/forms/d/e/ski/closedform" },
  );
  const stated = async (clubId: string, fieldKey: string, value: unknown, quote: string, url: string) =>
    upsertClaim(
      db,
      { clubId, fieldKey: fieldKey as never, value, assertionKind: "stated" },
      {
        sourceId: await upsertSource(db, { url, sourceType: "harvard_official" }),
        sourceType: "harvard_official",
        snapshotId: null,
        ingestionRunId: null,
        observedAt: new Date("2026-09-01T12:00:00Z"),
        quote,
        extractionMethod: "manual",
        extractorName: "test",
        extractorVersion: "1",
        isDirect: true,
      },
    );
  const officer = (t: string, slug: string, ...lines: string[]): [string, string, string, string] => [
    t,
    slug,
    "I run this club",
    lines.join("\n"),
  ];
  const rows: [string, string, string, string][] = [];
  const pull = (auto: boolean) =>
    pullSubmissions(db, {
      feedUrl: "https://script.test/exec?key=k",
      now: NOW,
      fetcher,
      store,
      auto,
      fetchImpl: async () => new Response(feed(...rows)),
    });
  let decisions: AutoDecision[];
  const of = (slug: string) => decisions.filter((d) => d.slug === slug);

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    await seedTaxonomy(db);
    for (const [key, name] of [
      ["debate", "Harvard Test Debate Club"],
      ["rowing", "Harvard Test Rowing Club"],
      ["film", "Harvard Test Film Society"],
      ["sailing", "Harvard Test Sailing Club"],
      ["ski", "Harvard Test Ski Club"],
      ["glee", "Harvard Test Glee Club"],
      ["origami", "Harvard Test Origami Club"],
      ["folding", "Harvard Test Paper Folding Society"],
      ["juggling", "Harvard Test Juggling Club"],
    ] as const)
      clubs[key] = await createClub(db, { name, slug: `harvard-test-${key}` });
    // The College directory flags the debate club "No Comping Requirement" (comp: false).
    await stated(
      clubs.debate!.id,
      "club.tag",
      "No Comping Requirement",
      "No Comping Requirement",
      "https://dir.test/debate",
    );
    // A person rejected the rowing club's member count of 40 before.
    const rowing40 = await stated(
      clubs.rowing!.id,
      "club.member_count",
      { kind: "exact", count: 40 },
      "40 members",
      "https://dir.test/rowing",
    );
    await db
      .update(schema.claim)
      .set({ status: "rejected", statusReason: "wrong" })
      .where(eq(schema.claim.id, rowing40.claimId));
    await resolveClubs(db, { now: NOW });

    rows.push(
      officer("10/27/2026 10:00:00", "harvard-test-debate", "How to join: comp"),
      officer("10/27/2026 10:01:00", "harvard-test-rowing", "Number of members: 40"),
      ["10/27/2026 10:02:00", "harvard-test-film", "Application link", `Application link: ${FORM("film")}`],
      ["10/27/2026 10:03:00", "harvard-test-sailing", "Application link", `Application link: ${FORM("sailing")}`],
      ["10/27/2026 10:04:00", "harvard-test-ski", "Application link", `Application link: ${FORM("ski")}`],
      [
        "10/27/2026 10:05:00",
        "harvard-test-glee",
        "Application link",
        "Application link: https://apply.elsewhere.test/glee",
      ],
      ["10/27/2026 10:06:00", "harvard-test-origami", "Dues", "Dues (amount and how often, or none): none"],
      ["10/27/2026 10:07:00", "harvard-test-juggling", "Dues", "Dues (amount and how often, or none): none"],
    );
    await pull(false);
    // A person rejects the juggling answer; the origami club is merged into the folding society.
    const [juggling] = await listSubmissions(db, { status: "pending" }).then((l) =>
      l.filter((x) => x.clubSlug === "harvard-test-juggling"),
    );
    await rejectProposal(db, { submissionId: juggling!.id, selector: "1", reason: "prank", actor: "editor", now: NOW });
    await mergeClubs(db, { absorbedId: clubs.origami!.id, survivorId: clubs.folding!.id, actor: "editor" });
    await resolveClubs(db, { now: NOW });
    // The same student sends the rejected answer again.
    rows.push(["10/28/2026 09:00:00", "harvard-test-juggling", "Dues", "Dues (amount and how often, or none): none"]);
    decisions = (await pull(true)).decisions;
  });
  afterAll(async () => close());

  it("a join mode the derived joining facts contradict waits, and stays waiting", async () => {
    expect(of("harvard-test-debate")).toMatchObject([
      { fieldKey: "club.join_mode", outcome: "waiting", reason: "the profile already shows something else" },
    ]);
    const again = await autoAcceptSubmissions(db, { now: NOW, fetcher, store });
    expect(again.filter((d) => d.slug === "harvard-test-debate")).toMatchObject([
      { outcome: "waiting", reason: `it ${DIFFERED_NOTE}` },
    ]);
  });

  it("a value a person rejected never comes back on its own", () => {
    expect(of("harvard-test-rowing")).toMatchObject([
      { outcome: "waiting", reason: "a person or the audit rejected this value before" },
    ]);
    expect(of("harvard-test-juggling")).toMatchObject([
      { outcome: "waiting", reason: "a person or the audit rejected this value before" },
    ]);
  });

  it("checks forms are open and name the club, and pages sit on the club's own site", () => {
    expect(of("harvard-test-film")).toMatchObject([{ outcome: "accepted", reason: "filled a blank" }]);
    expect(of("harvard-test-sailing")).toMatchObject([{ outcome: "waiting", reason: "the form is closed" }]);
    expect(of("harvard-test-ski")).toMatchObject([{ outcome: "waiting", reason: "the form is closed" }]);
    expect(of("harvard-test-glee")).toMatchObject([
      { outcome: "waiting", reason: "the page isn't on the club's own site" },
    ]);
  });

  it("an answer for a club merged since goes to the club it became", async () => {
    expect(of("harvard-test-folding")).toMatchObject([{ fieldKey: "club.dues", outcome: "accepted" }]);
    const [sub] = await db
      .select({ clubId: schema.studentSubmission.clubId })
      .from(schema.studentSubmission)
      .where(eq(schema.studentSubmission.clubId, clubs.folding!.id));
    expect(sub).toBeDefined();
  });
});
