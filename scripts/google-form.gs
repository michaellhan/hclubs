/**
 * The hclubs feedback form (docs/contributions.md). Google Apps Script.
 *
 * To update the live form (keeps its link, prefill links and all responses):
 *   1. Open https://script.new signed in as the form's owner.
 *   2. Replace the editor's contents with this file, choose `updateHclubsForm`, click Run,
 *      and approve the permission prompt ("create and edit your Google Forms").
 *   3. The Execution log lists what changed.
 *
 * `createHclubsForm` builds the same form from scratch (for a new owner); then put the
 * logged PREFILL_URL in NEXT_PUBLIC_CONTRIBUTE_FORM_URL.
 *
 * Responses feed for `pnpm hci submissions pull` (ADR 0052), set up once in the same project:
 *   1. Run `setupResponsesFeed` and approve the prompt; the log shows FEED_KEY.
 *   2. Deploy → New deployment → Web app. Execute as: Me. Who has access: Anyone. Deploy.
 *   3. In .env: SUBMISSIONS_FEED_URL=<the web app URL>?key=<FEED_KEY>
 * The feed returns the responses as CSV (the same columns as the sheet's download) only to a
 * request carrying the key. After pasting a new version of this file, Deploy → Manage
 * deployments → edit → Version: New version, so the web app runs the new code.
 *
 * Keep in sync with the site: every `formOption` in packages/core/src/contribute.ts must
 * be one of CHOICES exactly (a test checks), or Google leaves the question blank. The
 * importer finds columns by the words "club", "kind of update", "details" and "link".
 */

/** The live form (edit id). */
const FORM_ID = "1KGDNX7ZNl-urDd1cFZIc7xb_QG7I-55XvI7Ll7nCZdg";

const TITLE = "Help improve hclubs";

const DESCRIPTION = [
  "Tell us something about a Harvard club, or about the site. It takes about a minute.",
  "",
  "• Answer only what you know. Estimates are fine; just say so (“about 40 members”).",
  "• Missing info you add can show on hclubs.app within a day. A person checks anything that would change what a club's page already says.",
  "• This form is anonymous. Please don’t include anyone’s name, email or phone number.",
].join("\n");

const CONFIRMATION =
  "Thanks, that helps! If it fills in something hclubs didn't know, it can show within a day; " +
  "a person checks anything that changes what's there. You can send another answer below.";

/** Answers to "What kind of update?", most common first. */
const CHOICES = [
  "Add missing info about a club",
  "Fix something that's wrong",
  "Recruiting deadline or dates",
  "Application link",
  "How to join (comp, application, audition…)",
  "Who can join",
  "Time commitment",
  "Number of members",
  "Dues",
  "Website",
  "Instagram or other social account",
  "Club is inactive",
  "Club was renamed",
  "Club is listed twice",
  "A club that's missing from hclubs",
  "I run this club",
  "Feedback about the site",
  "Something else",
];

/** Each question: the titles it may have now (to find it) and what it should say. */
const QUESTIONS = {
  club: {
    was: ["Club", "Which club?"],
    title: "Which club?",
    help:
      "Filled in for you when you come from a club's page. Leave it blank for feedback about the site. " +
      "For a club that isn't on hclubs yet, write its name here.",
  },
  kind: {
    was: ["What kind of update?"],
    title: "What kind of update?",
    help: "Pick the closest one.",
  },
  details: {
    was: ["Details"],
    title: "Details",
    help:
      "Fill in the lines that apply and leave the rest blank. If you know when it applied, say so " +
      "(“Fall 2026”). For site feedback, tell us what to improve.",
  },
  source: {
    was: ["Source link (optional)", "Link where you saw it (optional)"],
    title: "Link where you saw it (optional)",
    help: "A club's page, post or application form that shows it. Instagram links are fine.",
  },
};

function applySettings_(form) {
  form
    .setTitle(TITLE)
    .setDescription(DESCRIPTION)
    .setConfirmationMessage(CONFIRMATION)
    .setCollectEmail(false)
    .setAllowResponseEdits(false)
    .setLimitOneResponsePerUser(false)
    .setShowLinkToRespondAgain(true)
    .setProgressBar(false);
}

function findItem_(form, q) {
  return form.getItems().find((item) => q.was.indexOf(item.getTitle()) !== -1) || null;
}

/** Edits the live form in place. Safe to run more than once. */
function updateHclubsForm() {
  const form = FormApp.openById(FORM_ID);
  applySettings_(form);
  const log = [];
  for (const key of Object.keys(QUESTIONS)) {
    const q = QUESTIONS[key];
    const item = findItem_(form, q);
    if (!item) throw new Error('Question not found: "' + q.was[0] + '". Was it renamed by hand?');
    item.setTitle(q.title).setHelpText(q.help);
    if (key === "kind") {
      const choice = item.asMultipleChoiceItem();
      choice.setChoiceValues(CHOICES).setRequired(true);
    }
    if (key === "details") item.asParagraphTextItem().setRequired(true);
    log.push(q.title);
  }
  Logger.log("Updated: " + TITLE + " — " + log.join(" | "));
  Logger.log("Choices: " + CHOICES.length);
  Logger.log("FORM_URL=" + form.getPublishedUrl());
}

/** Builds the same form from scratch in your Drive. */
function createHclubsForm() {
  const form = FormApp.create(TITLE);
  applySettings_(form);
  const club = form.addTextItem().setTitle(QUESTIONS.club.title).setHelpText(QUESTIONS.club.help);
  const kind = form
    .addMultipleChoiceItem()
    .setTitle(QUESTIONS.kind.title)
    .setHelpText(QUESTIONS.kind.help)
    .setChoiceValues(CHOICES)
    .setRequired(true);
  const details = form
    .addParagraphTextItem()
    .setTitle(QUESTIONS.details.title)
    .setHelpText(QUESTIONS.details.help)
    .setRequired(true);
  form.addTextItem().setTitle(QUESTIONS.source.title).setHelpText(QUESTIONS.source.help);

  // A prefill link with placeholders the site fills per club and kind of update.
  const prefilled = form
    .createResponse()
    .withItemResponse(club.createResponse("CLUBREF"))
    .withItemResponse(kind.createResponse(CHOICES[0]))
    .withItemResponse(details.createResponse("DETAILS"))
    .toPrefilledUrl()
    .replace("CLUBREF", "{clubref}")
    .replace(encodeURIComponent(CHOICES[0]).replace(/%20/g, "+"), "{type}")
    .replace("DETAILS", "{details}");
  Logger.log("FORM_URL=" + form.getPublishedUrl());
  Logger.log("PREFILL_URL=" + prefilled);
  Logger.log("EDIT_URL=" + form.getEditUrl());
}

/** Creates the responses feed's key once (kept in Script Properties) and logs it. */
function setupResponsesFeed() {
  const props = PropertiesService.getScriptProperties();
  let key = props.getProperty("FEED_KEY");
  if (!key) {
    key = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, "");
    props.setProperty("FEED_KEY", key);
  }
  // Reading the responses here makes the permission prompt cover what the feed does.
  Logger.log("Responses so far: " + FormApp.openById(FORM_ID).getResponses().length);
  Logger.log("FEED_KEY=" + key);
}

/** The responses as CSV for a request with ?key=FEED_KEY; "forbidden" otherwise. */
function doGet(e) {
  const key = PropertiesService.getScriptProperties().getProperty("FEED_KEY");
  if (!key || !e || !e.parameter || e.parameter.key !== key)
    return ContentService.createTextOutput("forbidden").setMimeType(ContentService.MimeType.TEXT);
  const form = FormApp.openById(FORM_ID);
  const items = form
    .getItems()
    .filter((item) => ["TEXT", "PARAGRAPH_TEXT", "MULTIPLE_CHOICE", "LIST", "CHECKBOX"].indexOf(String(item.getType())) !== -1);
  const cell = (v) => '"' + String(v === undefined || v === null ? "" : v).replace(/"/g, '""') + '"';
  // Only the questions' answers: never the respondent's email, even if collection is turned on.
  const rows = [["Timestamp"].concat(items.map((item) => item.getTitle()))];
  for (const r of form.getResponses()) {
    const byItem = {};
    for (const ir of r.getItemResponses()) {
      const v = ir.getResponse();
      byItem[ir.getItem().getId()] = Array.isArray(v) ? v.join(", ") : v;
    }
    rows.push(
      [Utilities.formatDate(r.getTimestamp(), "America/New_York", "M/d/yyyy H:mm:ss")].concat(
        items.map((item) => byItem[item.getId()]),
      ),
    );
  }
  const csv = rows.map((row) => row.map(cell).join(",")).join("\r\n");
  return ContentService.createTextOutput(csv).setMimeType(ContentService.MimeType.CSV);
}
