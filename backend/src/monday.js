const { CLAIMS_BOARD_ID, CLAIM_COLUMNS, SUBSCRIPTION_BOARD_ID, HELP_MESSAGE_COLUMN, COLUMNS, ORDER_COLUMNS, PATIENT_COLUMNS } = require("./config");
const { enqueueWriteAndWait, startWorker } = require("./queue");
const { createFridayForward } = require("./fridayForward");
const { createFridayShadow } = require("./fridayShadow");

const MONDAY_TOKEN = process.env.MONDAY_TOKEN;
// Monday's API address is a setting (MONDAY_API_URL); unset = today's address. On the day Monday is left, one
// variable points the portal at Friday's /v2.
const API_URL = process.env.MONDAY_API_URL || "https://api.monday.com/v2";

// The Friday forward (src/fridayForward.js, the same module reorder-patient-form carries): every mutation Monday
// accepts through mondayQuery below is handed to Friday (Medically Modern's own board app, which shadows the
// Subscription board until Monday is left) afterwards, exactly as sent, in the background. It never throws and
// never delays Monday's answer. OFF unless FRIDAY_FORWARD=1 with FRIDAY_URL, FRIDAY_API_KEY and FRIDAY_BOARD_IDS
// (18407459988). A give-up is pushed to ntfy when NTFY_BASE (or NTFY_URL) and NTFY_TOPIC are set.
// Its alerts go out in the one alert format (alerts.js, §5.134 step 2), runbook docs/alerts.md.
const { usPhone } = require("./loginCode");
const { fridayForwardAlert } = require("./alerts");
const fridayForward = createFridayForward({ env: process.env, log: console.log, service: "mm-subscriber-portal", alert: fridayForwardAlert() });

// The Friday read shadow (src/fridayShadow.js, the same file every service that reads Monday carries): after a READ
// through mondayQuery has Monday's answer, the read and that answer are handed to Friday's /v2/shadow, which runs it on
// Friday and keeps how the two compare (counts and paths, never a value). Started on a later turn of the event loop,
// never awaited, never throws, never retried: it cannot delay, change or fail a Monday read. Only the final answer of
// mondayQuery's retries, never a mutation. OFF unless FRIDAY_SHADOW=1 (reuses FRIDAY_URL / FRIDAY_API_KEY). /health
// shows its counts.
const fridayShadow = createFridayShadow({ env: process.env, log: console.log, reader: "mm-patient-portal" });

// Whether to route writes through the queue (enabled after worker starts)
let _queueEnabled = false;

// ─── Input validation ───

function validateNumericId(id, label = "ID") {
  const str = String(id);
  if (!/^\d+$/.test(str)) throw new Error(`Invalid ${label}: must be numeric, got "${str}"`);
  return str;
}

function validateColumnId(id) {
  const str = String(id);
  if (!/^[a-z0-9_]+$/.test(str)) throw new Error(`Invalid column ID: got "${str}"`);
  return str;
}

// ─── Monday GraphQL client ───

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;

async function mondayQuery(query, variables = {}, _attempt = 1) {
  const startedAt = Date.now();
  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: MONDAY_TOKEN,
      "API-Version": "2024-10",
    },
    body: JSON.stringify({ query, variables }),
  });

  // Handle 429 rate limit with exponential backoff
  if (res.status === 429) {
    if (_attempt > MAX_RETRIES) {
      throw new Error("Monday API rate limit exceeded after retries");
    }
    const retryAfter = parseInt(res.headers.get("retry-after") || "0", 10);
    const delay = retryAfter > 0
      ? retryAfter * 1000
      : BASE_DELAY_MS * Math.pow(2, _attempt - 1) + Math.random() * 500;
    console.warn(`[monday] Rate limited (429), retrying in ${Math.round(delay)}ms (attempt ${_attempt}/${MAX_RETRIES})`);
    await new Promise((r) => setTimeout(r, delay));
    return mondayQuery(query, variables, _attempt + 1);
  }

  // Handle 5xx server errors with retry
  if (res.status >= 500 && _attempt <= MAX_RETRIES) {
    const delay = BASE_DELAY_MS * Math.pow(2, _attempt - 1);
    console.warn(`[monday] Server error ${res.status}, retrying in ${delay}ms (attempt ${_attempt}/${MAX_RETRIES})`);
    await new Promise((r) => setTimeout(r, delay));
    return mondayQuery(query, variables, _attempt + 1);
  }

  // The body as text, then parsed: the same errors as res.json(), and the read shadow gets Monday's answer as it came.
  const text = await res.text();
  const data = JSON.parse(text);

  // Monday sometimes returns rate limit info in the response body
  if (data.errors) {
    const rateLimitError = data.errors.find((e) => e.message?.toLowerCase().includes("rate limit") || e.extensions?.code === "RATE_LIMITED");
    if (rateLimitError && _attempt <= MAX_RETRIES) {
      const delay = BASE_DELAY_MS * Math.pow(2, _attempt - 1) + Math.random() * 500;
      console.warn(`[monday] Rate limit in response body, retrying in ${Math.round(delay)}ms (attempt ${_attempt}/${MAX_RETRIES})`);
      await new Promise((r) => setTimeout(r, delay));
      return mondayQuery(query, variables, _attempt + 1);
    }
    throw new Error(`Monday API error: ${JSON.stringify(data.errors)}`);
  }

  // Log complexity budget if available
  if (data.account_id !== undefined || data.complexity) {
    console.log(`[monday] Complexity: ${JSON.stringify(data.complexity || "n/a")}`);
  }

  fridayForward.onMutation({ query, variables, data: data.data }); // Monday said yes: Friday hears the same write
  // A read Monday answered (the final try only: a retry returned above): handed to the read shadow on a later turn,
  // never awaited. The shadow skips a mutation itself.
  if (res.ok) fridayShadow.onRead({ query, variables, apiVersion: "2024-10", status: res.status, text, ms: Date.now() - startedAt });
  return data.data;
}

// ─── Find patient by phone on subscription board ───

async function findPatientByPhone(phone) {
  const digits = phone.replace(/\D/g, "");
  const safeBoard = validateNumericId(SUBSCRIPTION_BOARD_ID, "board ID");
  const safePhoneCol = validateColumnId(COLUMNS.PHONE);

  const data = await mondayQuery(`{
    items_page_by_column_values(
      board_id: ${safeBoard},
      limit: 10,
      columns: [{column_id: "${safePhoneCol}", column_values: ["${digits}"]}]
    ) {
      items {
        id name group { id title }
        column_values(ids: ["${safePhoneCol}", "${validateColumnId(COLUMNS.PATIENT_UID)}"]) {
          id text value
        }
      }
    }
  }`);

  const items = data.items_page_by_column_values?.items || [];
  if (items.length === 0) return null;

  const match = items.find((item) => {
    const uidCol = item.column_values.find((c) => c.id === COLUMNS.PATIENT_UID);
    return uidCol?.text;
  }) || items[0];

  const uidCol = match.column_values.find((c) => c.id === COLUMNS.PATIENT_UID);
  const phoneCol = match.column_values.find((c) => c.id === COLUMNS.PHONE);

  return {
    itemId: match.id,
    name: match.name,
    uid: uidCol?.text || null,
    phone: phoneCol?.text || digits,
    group: match.group,
  };
}

// ─── Every row on a phone number, for the app's sign-in (loginCode.js) ───
// Unlike findPatientByPhone this never picks one: a number can belong to a whole family.

// ⚠️ Search with the ten digits ALONE. Monday matches a phone column by "contains", and given two values wants both: with
// ["3105550142", "13105550142"] it returned only rows stored with the leading 1 and silently missed the rest (live board,
// 2026-12-14). "Contains" can also match a longer number, so the caller's rows are checked to be exactly this phone.
const onThisPhone = (digits, text) => usPhone(text) === usPhone(digits);

async function findPatientsByPhone(phone) {
  const digits = usPhone(phone);
  const safeBoard = validateNumericId(SUBSCRIPTION_BOARD_ID, "board ID");
  const phoneCol = validateColumnId(COLUMNS.PHONE);
  const uidCol = validateColumnId(COLUMNS.PATIENT_UID);
  const dobCol = validateColumnId(COLUMNS.DOB);
  const statusCol = validateColumnId(COLUMNS.STATUS);

  const data = await mondayQuery(`{
    items_page_by_column_values(
      board_id: ${safeBoard},
      limit: 100,
      columns: [{column_id: "${phoneCol}", column_values: ["${digits}"]}]
    ) {
      items { id name column_values(ids: ["${uidCol}", "${dobCol}", "${statusCol}", "${phoneCol}"]) { id text } }
    }
  }`);

  const text = (item, id) => item.column_values.find((c) => c.id === id)?.text || "";
  return (data.items_page_by_column_values?.items || []).filter((item) => onThisPhone(digits, text(item, phoneCol))).map((item) => ({
    itemId: item.id, name: item.name, uid: text(item, uidCol) || null, dob: text(item, dobCol), status: text(item, statusCol),
  }));
}

// ─── Every row of one patient, for orders in the app (orders.js). Read only. ───

async function findOrderRows(uid) {
  const ids = { status: COLUMNS.STATUS, nextOrder: COLUMNS.NEXT_ORDER, token: ORDER_COLUMNS.REORDER_TOKEN, link: ORDER_COLUMNS.REORDER_LINK, response: ORDER_COLUMNS.PATIENT_ORDER_RESPONSE };
  const data = await mondayQuery(
    `query ($board: ID!, $col: String!, $uid: String!, $ids: [String!]) {
      items_page_by_column_values(board_id: $board, limit: 25, columns: [{column_id: $col, column_values: [$uid]}]) {
        items { id name column_values(ids: $ids) { id text } }
      }
    }`,
    { board: SUBSCRIPTION_BOARD_ID, col: COLUMNS.PATIENT_UID, uid, ids: Object.values(ids) }
  );
  return (data.items_page_by_column_values?.items || []).map((item) => ({
    itemId: String(item.id), name: item.name,
    ...Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, item.column_values.find((c) => c.id === id)?.text || ""])),
  }));
}

// ─── Every claim on a phone number, for bills in the app (bills.js, which also checks the birth date). Read only. ───

async function findBillRows(phone) {
  const { phone: phoneCol, ...fields } = CLAIM_COLUMNS;
  const digits = usPhone(phone);
  const data = await mondayQuery(
    `query ($board: ID!, $col: String!, $phones: [String]!, $ids: [String!]) {
      items_page_by_column_values(board_id: $board, limit: 100, columns: [{column_id: $col, column_values: $phones}]) {
        items { id name group { id } column_values(ids: $ids) { id text } }
      }
    }`,
    { board: CLAIMS_BOARD_ID, col: phoneCol, phones: [digits], ids: [phoneCol, ...Object.values(fields)] }
  );
  return (data.items_page_by_column_values?.items || []).filter((item) => onThisPhone(digits, item.column_values.find((c) => c.id === phoneCol)?.text)).map((item) => ({
    itemId: String(item.id), name: item.name, group: item.group?.id || "",
    ...Object.fromEntries(Object.entries(fields).map(([k, id]) => [k, item.column_values.find((c) => c.id === id)?.text || ""])),
  }));
}

// ─── Find patient by UID on subscription board ───

async function findPatientByUid(uid) {
  const safeBoard = validateNumericId(SUBSCRIPTION_BOARD_ID, "board ID");
  const safeCol = validateColumnId(COLUMNS.PATIENT_UID);

  const data = await mondayQuery(`{
    items_page_by_column_values(
      board_id: ${safeBoard},
      limit: 1,
      columns: [{column_id: "${safeCol}", column_values: ["${uid.replace(/"/g, "")}"]}]
    ) {
      items {
        id name group { id title }
        column_values { id type text value }
      }
    }
  }`);

  return data.items_page_by_column_values?.items?.[0] || null;
}

// ─── Get full patient data (parsed into portal-friendly shape) ───

async function getPatientData(uid) {
  const item = await findPatientByUid(uid);
  if (!item) return null;

  const col = (id) => {
    const c = item.column_values.find((cv) => cv.id === id);
    return c?.text || "";
  };

  const colValue = (id) => {
    const c = item.column_values.find((cv) => cv.id === id);
    try { return c?.value ? JSON.parse(c.value) : null; } catch { return null; }
  };

  return {
    itemId: item.id,
    name: item.name,
    group: item.group?.title || "",

    // Subscription core
    status: col(COLUMNS.STATUS),
    daysToOrder: col(COLUMNS.DAYS_TO_ORDER),
    orderingCycle: col(COLUMNS.ORDERING_CYCLE),
    nextOrder: col(COLUMNS.NEXT_ORDER),
    subscription: col(COLUMNS.SUBSCRIPTION),
    orderType: col(COLUMNS.ORDER_TYPE),

    // Demographics
    dob: col(COLUMNS.DOB),
    gender: col(COLUMNS.GENDER),
    phone: col(COLUMNS.PHONE),
    email: col(COLUMNS.EMAIL),
    address: col(COLUMNS.ADDRESS),

    // Insurance
    primaryInsurance: col(COLUMNS.PRIMARY_INS),
    memberId1: col(COLUMNS.MEMBER_ID_1),
    secondaryInsurance: col(COLUMNS.SECONDARY_INS),
    memberId2: col(COLUMNS.MEMBER_ID_2),

    // Medical necessity
    cgmCoverage: col(COLUMNS.CGM_COVERAGE),
    mrStatus: col(COLUMNS.MR_STATUS),
    mnExpiry: col(COLUMNS.MN_EXPIRY),
    diagnosis: col(COLUMNS.DIAGNOSIS),

    // Sensors auth
    sensorsAuth: col(COLUMNS.SENSORS_AUTH),
    sensorsAuthId: col(COLUMNS.SENSORS_AUTH_ID),
    sensorsUnits: col(COLUMNS.SENSORS_UNITS),
    sensorsStart: col(COLUMNS.SENSORS_START),
    sensorsEnd: col(COLUMNS.SENSORS_END),

    // Supplies auth
    suppliesAuth: col(COLUMNS.SUPPLIES_AUTH),
    infusionAuthId: col(COLUMNS.INFUSION_AUTH_ID),
    cartridgeAuthId: col(COLUMNS.CARTRIDGE_AUTH_ID),
    suppliesUnits: col(COLUMNS.SUPPLIES_UNITS),
    suppliesStart: col(COLUMNS.SUPPLIES_START),
    suppliesEnd: col(COLUMNS.SUPPLIES_END),

    // Order details
    sensorsType: col(COLUMNS.SENSORS_TYPE),
    suppliesType: col(COLUMNS.SUPPLIES_TYPE),
    infusionSet1: col(COLUMNS.INFUSION_SET_1),
    infQty1: col(COLUMNS.INF_QTY_1),
    infusionSet2: col(COLUMNS.INFUSION_SET_2),
    infQty2: col(COLUMNS.INF_QTY_2),

    // Doctor
    doctorName: col(COLUMNS.DOCTOR_NAME),
    doctorAddress: col(COLUMNS.DOCTOR_ADDRESS),
    doctorPhone: col(COLUMNS.DOCTOR_PHONE),
    doctorFax: col(COLUMNS.DOCTOR_FAX),

    // Portal notes
    portalNotes: col(COLUMNS.PORTAL_NOTES),
  };
}

// ─── A message or request from the app ───
// Saved where the reorder form saves its "Need a hand?" messages, in the same format (reorder-patient-form
// writeHelpMessage): the Command Center's Patient Questions and Communications inbox read that column
// (command-center-test services/monday-gateway/reorderQuestionsRules.mjs), so staff have nowhere new to look.
// One entry: "[12/14/26, 2:03 PM ET]", then "[topic]" when there is one, then the words. Newest last.

async function appendHelpMessage(uid, message, topic) {
  const item = await findPatientByUid(uid);
  if (!item) throw new Error("Patient not found");

  const stamp = new Date().toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "short", timeStyle: "short" });
  const entry = `[${stamp} ET]\n${topic ? `[${topic}]\n` : ""}${message}`;
  const existing = extractNoteText(item.column_values.find((c) => c.id === HELP_MESSAGE_COLUMN));

  await mondayQuery(WRITE_MUTATION, {
    boardId: SUBSCRIPTION_BOARD_ID, itemId: validateNumericId(item.id, "item ID"), columnId: HELP_MESSAGE_COLUMN,
    value: JSON.stringify({ text: existing ? `${existing}\n\n${entry}` : entry }),
  });
}

// ═══════════════════════════════════════════════════════
// UPDATE PATIENT FIELDS IN MONDAY
// Per-field writes — matches command-center pattern exactly.
// Status columns use {index} writes so we NEVER create new labels.
// Each field writes independently — failures don't block other fields.
// ═══════════════════════════════════════════════════════

// Field definitions: portal name → Monday column ID + write type
const FIELD_TO_COLUMN = {
  name:              { col: null, type: "name", label: "Name" },
  dob:               { col: COLUMNS.DOB, type: "text", label: "Date of Birth" },
  gender:            { col: COLUMNS.GENDER, type: "status", label: "Gender" },
  address:           { col: COLUMNS.ADDRESS, type: "location", label: "Address" },
  phone:             { col: COLUMNS.PHONE, type: "phone", label: "Phone" },
  email:             { col: COLUMNS.EMAIL, type: "email", label: "Email" },
  primaryInsurance:  { col: COLUMNS.PRIMARY_INS, type: "status", label: "Primary Insurance" },
  memberId1:         { col: COLUMNS.MEMBER_ID_1, type: "text", label: "Member ID 1" },
  secondaryInsurance:{ col: COLUMNS.SECONDARY_INS, type: "status", label: "Secondary Insurance" },
  memberId2:         { col: COLUMNS.MEMBER_ID_2, type: "text", label: "Member ID 2" },
  doctorName:        { col: COLUMNS.DOCTOR_NAME, type: "text", label: "Doctor Name" },
  doctorAddress:     { col: COLUMNS.DOCTOR_ADDRESS, type: "location", label: "Doctor Address" },
  doctorPhone:       { col: COLUMNS.DOCTOR_PHONE, type: "phone", label: "Doctor Phone" },
  sensorsType:       { col: COLUMNS.SENSORS_TYPE, type: "status", label: "Sensors Type" },
  suppliesType:      { col: COLUMNS.SUPPLIES_TYPE, type: "status", label: "Supplies Type" },
  infusionSet1:      { col: COLUMNS.INFUSION_SET_1, type: "status", label: "Infusion Set 1" },
  infQty1:           { col: COLUMNS.INF_QTY_1, type: "numeric", label: "Infusion Qty 1" },
  infusionSet2:      { col: COLUMNS.INFUSION_SET_2, type: "status", label: "Infusion Set 2" },
  infQty2:           { col: COLUMNS.INF_QTY_2, type: "numeric", label: "Infusion Qty 2" },
};

function isBlank(v) {
  return !v || v === "—" || v.trim() === "";
}

// ─── Queued write helper ───
// Routes mutations through BullMQ when available, falls back to direct writes

async function mondayWrite(query, variables, label = "write") {
  if (_queueEnabled) {
    return enqueueWriteAndWait(query, variables, label);
  }
  return mondayQuery(query, variables);
}

// ─── Per-column write helpers ───

const WRITE_MUTATION = `mutation ($boardId: ID!, $itemId: ID!, $columnId: String!, $value: JSON!) {
  change_column_value(board_id: $boardId, item_id: $itemId, column_id: $columnId, value: $value) { id }
}`;

async function writeText(itemId, columnId, text) {
  await mondayWrite(WRITE_MUTATION, {
    boardId: SUBSCRIPTION_BOARD_ID, itemId, columnId, value: JSON.stringify(text),
  }, `text:${columnId}`);
}

async function writeStatusIndex(itemId, columnId, index) {
  await mondayWrite(WRITE_MUTATION, {
    boardId: SUBSCRIPTION_BOARD_ID, itemId, columnId, value: JSON.stringify({ index }),
  }, `status:${columnId}`);
}

async function writePhone(itemId, columnId, rawPhone) {
  const digits = rawPhone.replace(/\D/g, "");
  if (!digits) throw new Error("Empty phone number");
  await mondayWrite(WRITE_MUTATION, {
    boardId: SUBSCRIPTION_BOARD_ID, itemId, columnId,
    value: JSON.stringify({ phone: digits, countryShortName: "US" }),
  }, `phone:${columnId}`);
}

async function writeEmail(itemId, columnId, email) {
  await mondayWrite(WRITE_MUTATION, {
    boardId: SUBSCRIPTION_BOARD_ID, itemId, columnId,
    value: JSON.stringify({ email, text: email }),
  }, `email:${columnId}`);
}

async function writeLocation(itemId, columnId, address, lat = 0, lng = 0) {
  await mondayWrite(WRITE_MUTATION, {
    boardId: SUBSCRIPTION_BOARD_ID, itemId, columnId,
    value: JSON.stringify({ address, lat, lng }),
  });
}

async function writeNumber(itemId, columnId, num) {
  await mondayWrite(WRITE_MUTATION, {
    boardId: SUBSCRIPTION_BOARD_ID, itemId, columnId,
    value: JSON.stringify(String(parseFloat(num) || 0)),
  }, `number:${columnId}`);
}

// ─── Status label → index resolver ───
// Fetches Monday's real column settings, builds normalized label → index lookup.
// Uses index-based writes so we NEVER create new labels.

// Cached with a TTL, not for the process lifetime. Board labels DO get edited
// (the July 2026 infusion-set dedup removed 18 labels across two columns), and a
// permanently-cached map keeps resolving to indexes that no longer exist — which
// Monday accepts as a blank rather than an error. A stale entry can therefore
// silently blank a patient's infusion set until someone redeploys. Five minutes
// bounds that window without making a settings query per write.
const STATUS_INDEX_TTL_MS = 5 * 60 * 1000;
let _statusIndexCache = null;
let _statusIndexCacheAt = 0;

async function getStatusIndexMap() {
  if (_statusIndexCache && Date.now() - _statusIndexCacheAt < STATUS_INDEX_TTL_MS) {
    return _statusIndexCache;
  }
  const data = await mondayQuery(`{ boards(ids: ${validateNumericId(SUBSCRIPTION_BOARD_ID)}) { columns { id type settings_str } } }`);
  const map = {};
  for (const col of data.boards[0].columns) {
    if (col.type !== "status") continue;
    try {
      const settings = JSON.parse(col.settings_str);
      if (settings.labels) {
        map[col.id] = {};
        for (const [idx, label] of Object.entries(settings.labels)) {
          if (!label) continue;
          // Normalize: collapse all Unicode/special spaces to single regular space, trim, lowercase
          const normalized = label.replace(/[\s  ]+/g, " ").trim().toLowerCase();
          // Higher indices (regular-space versions) overwrite older Unicode-space ones
          map[col.id][normalized] = parseInt(idx, 10);
        }
      }
    } catch {}
  }
  _statusIndexCache = map;
  _statusIndexCacheAt = Date.now();
  return map;
}

function resolveStatusIndex(columnId, portalValue, indexMap) {
  if (!indexMap[columnId]) return null;
  const normalized = portalValue.replace(/[\s  ]+/g, " ").trim().toLowerCase();
  const idx = indexMap[columnId][normalized];
  return idx !== undefined ? idx : null;
}

// ─── Update patient fields — per-field writes with error collection ───

async function updatePatientData(uid, updates) {
  const item = await findPatientByUid(uid);
  if (!item) throw new Error("Patient not found");
  const itemId = validateNumericId(item.id, "item ID");

  // Load Monday status index map (cached after first call)
  const indexMap = await getStatusIndexMap();

  // Build task list — each field gets its own independent write
  const tasks = [];
  const failures = [];

  // Skip metadata fields (lat/lng are consumed by their parent location field)
  const skipFields = new Set(["addressLat", "addressLng", "doctorAddressLat", "doctorAddressLng"]);

  for (const [field, value] of Object.entries(updates)) {
    if (skipFields.has(field)) continue;
    if (isBlank(value)) continue;
    const mapping = FIELD_TO_COLUMN[field];
    if (!mapping) continue;

    // Item name — write directly, no stripping
    if (field === "name") {
      tasks.push({
        label: mapping.label,
        fn: async () => {
          await mondayQuery(`mutation { change_simple_column_value(board_id: ${validateNumericId(SUBSCRIPTION_BOARD_ID)}, item_id: ${itemId}, column_id: "name", value: ${JSON.stringify(value.trim())}) { id } }`);
        },
      });
      continue;
    }

    if (!mapping.col) continue;

    switch (mapping.type) {
      case "text":
        tasks.push({ label: mapping.label, fn: () => writeText(itemId, mapping.col, value) });
        break;
      case "numeric":
        tasks.push({ label: mapping.label, fn: () => writeNumber(itemId, mapping.col, value) });
        break;
      case "phone":
        tasks.push({ label: mapping.label, fn: () => writePhone(itemId, mapping.col, value) });
        break;
      case "email":
        tasks.push({ label: mapping.label, fn: () => writeEmail(itemId, mapping.col, value) });
        break;
      case "location": {
        // Pull lat/lng from companion fields (sent by frontend from Google Places)
        let lat = 0, lng = 0;
        if (field === "address") {
          lat = parseFloat(updates.addressLat) || 0;
          lng = parseFloat(updates.addressLng) || 0;
        } else if (field === "doctorAddress") {
          lat = parseFloat(updates.doctorAddressLat) || 0;
          lng = parseFloat(updates.doctorAddressLng) || 0;
        }
        tasks.push({ label: mapping.label, fn: () => writeLocation(itemId, mapping.col, value, lat, lng) });
        break;
      }
      case "status": {
        const idx = resolveStatusIndex(mapping.col, value, indexMap);
        if (idx === null) {
          // Value not found in Monday's labels — reject, never create new label
          failures.push(`${mapping.label}: "${value}" is not a valid option`);
          break;
        }
        tasks.push({ label: mapping.label, fn: () => writeStatusIndex(itemId, mapping.col, idx) });
        break;
      }
    }
  }

  // Execute all writes in parallel, collect individual failures
  const results = await Promise.all(
    tasks.map(async (task) => {
      try {
        await task.fn();
        return null; // success
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[monday] Write failed for ${task.label}: ${msg}`);
        return `${task.label}: ${msg}`;
      }
    })
  );

  for (const r of results) {
    if (r) failures.push(r);
  }

  const saved = tasks.length - results.filter(Boolean).length;

  if (failures.length > 0) {
    return { partial: true, saved, failures };
  }

  return { partial: false, saved: tasks.length, failures: [] };
}

// ─── Append note to Patient Portal Notes column ───

const PORTAL_NOTES_COLUMN = "long_text_mm3evvzj";

// Extract clean text from Monday's long_text column value.
// Monday stores it as JSON {"text":"..."} — the .text field in column_values
// sometimes returns the raw string, sometimes the JSON blob. Handle both.
function extractNoteText(colValue) {
  const raw = colValue?.text || "";
  if (!raw) return "";
  // If it looks like nested JSON, unwrap until we get plain text
  let text = raw;
  for (let i = 0; i < 5; i++) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === "string") { text = parsed; continue; }
      if (parsed && typeof parsed.text === "string") { text = parsed.text; continue; }
      break;
    } catch { break; }
  }
  return text.trim();
}

function formatTimestamp() {
  return new Date().toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true,
  });
}

async function appendPatientNote(uid, note) {
  const item = await findPatientByUid(uid);
  if (!item) throw new Error("Patient not found");
  const itemId = validateNumericId(item.id, "item ID");

  const notesCol = item.column_values.find((c) => c.id === PORTAL_NOTES_COLUMN);
  const existing = extractNoteText(notesCol);

  const newEntry = `[${formatTimestamp()}] ${note}`;
  const updated = existing ? `${newEntry}\n\n${existing}` : newEntry;

  // Monday long_text column expects value as: JSON string of {text: "content"}
  const value = JSON.stringify({ text: updated });
  await mondayQuery(WRITE_MUTATION, {
    boardId: SUBSCRIPTION_BOARD_ID, itemId, columnId: PORTAL_NOTES_COLUMN, value,
  });

  return true;
}

// ─── Pause subscription — flip status to Paused + append note ───

async function pauseSubscription(uid, reason) {
  const item = await findPatientByUid(uid);
  if (!item) throw new Error("Patient not found");
  const itemId = validateNumericId(item.id, "item ID");

  // Resolve "Paused" to its Monday index
  const indexMap = await getStatusIndexMap();
  const statusCol = COLUMNS.STATUS;
  const pausedIndex = resolveStatusIndex(statusCol, "Paused", indexMap);
  if (pausedIndex === null) throw new Error("Could not resolve 'Paused' status index");

  // Write status to Paused
  await writeStatusIndex(itemId, statusCol, pausedIndex);

  // Append note with reason
  const notesCol = item.column_values.find((c) => c.id === PORTAL_NOTES_COLUMN);
  const existing = extractNoteText(notesCol);

  const newEntry = `[${formatTimestamp()}] PAUSE REQUEST: ${reason}`;
  const updated = existing ? `${newEntry}\n\n${existing}` : newEntry;

  const value = JSON.stringify({ text: updated });
  await mondayQuery(WRITE_MUTATION, {
    boardId: SUBSCRIPTION_BOARD_ID, itemId, columnId: PORTAL_NOTES_COLUMN, value,
  });

  return true;
}

// ─── Initialize write queue ───

function initWriteQueue() {
  try {
    startWorker(mondayQuery);
    _queueEnabled = true;
    console.log("[monday] Write queue enabled — mutations routed through BullMQ");
  } catch (err) {
    console.warn("[monday] Write queue unavailable, using direct writes:", err.message);
    _queueEnabled = false;
  }
}

module.exports = {
  fridayForward,
  fridayShadow,
  mondayQuery,
  findPatientByPhone,
  findPatientsByPhone,
  findOrderRows,
  findBillRows,
  findPatientByUid,
  getPatientData,
  appendHelpMessage,
  updatePatientData,
  appendPatientNote,
  pauseSubscription,
  initWriteQueue,
};
