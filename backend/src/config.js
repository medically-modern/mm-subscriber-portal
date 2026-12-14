// ─── Board & Column Configuration ───
// Maps Monday.com Subscription Board columns to portal data model

const SUBSCRIPTION_BOARD_ID = "18407459988";

// Column IDs — Subscription Board
const COLUMNS = {
  // Core subscription
  STATUS:           "color_mm2t7tdy",     // Active / Paused / Dead
  DAYS_TO_ORDER:    "color_mkxmtv9c",     // 10 Days, 20 Days, ... Today, Order Day Passed
  ORDERING_CYCLE:   "color_mkyjawhq",     // Benefits, Order, Next Order Awaiting, Confirm Order
  NEXT_ORDER:       "date_mkp0nvf1",      // Next order date
  SUBSCRIPTION:     "color_mm273mv8",     // Sensors / Supplies / Sensors & Supplies
  ORDER_TYPE:       "color_mm2w6kd",      // First Order / Reorder
  PATIENT_UID:      "text_mm3af3zt",      // Patient UID (links to pipeline)

  // Demographics
  DOB:              "text_mkvdefh1",
  GENDER:           "color_mm1zgyy2",
  PHONE:            "phone_mkp0q3cw",
  EMAIL:            "email_mkp01rrw",
  ADDRESS:          "location_mkp0rs0v",

  // Insurance
  PRIMARY_INS:      "color_mm254qxj",
  MEMBER_ID_1:      "text_mkvp6zfg",
  SECONDARY_INS:    "color_mm25cr82",
  MEMBER_ID_2:      "text_mm25cpx6",

  // Medical necessity
  CGM_COVERAGE:     "color_mm2cmgqe",
  MR_STATUS:        "color_mktyr8xg",     // MR Valid / etc
  MN_EXPIRY:        "date_mkp09gra",
  // Diagnosis became a dropdown on 2026-09-21 (a status column caps at 39
  // labels, so monday was silently dropping new ICD-10 codes at HTTP 200).
  // The status column is still on the board as "Diagnosis (retired)", which
  // is why reading it never errored — it just goes blank for rows created
  // after the migration. Multi-select: text can come back as "E11.65, E10.9".
  DIAGNOSIS:        "dropdown_mm7d2p2h",

  // Sensors auth
  SENSORS_AUTH:     "color_mm25t997",
  SENSORS_AUTH_ID:  "text_mkwbkq9d",
  SENSORS_UNITS:    "numeric_mkwbzsg2",
  SENSORS_START:    "date_mkwb4q5e",
  SENSORS_END:      "date_mkwbvr6t",

  // Supplies auth
  SUPPLIES_AUTH:    "color_mm27snkq",
  INFUSION_AUTH_ID: "text_mm28v64f",
  CARTRIDGE_AUTH_ID:"text_mm255y04",
  SUPPLIES_UNITS:   "numeric_mm25mf8k",
  SUPPLIES_START:   "date_mm25csyr",
  SUPPLIES_END:     "date_mm255cs4",

  // Order details
  SENSORS_TYPE:     "color_mkxmdscr",     // FreeStyle Libre 3 Plus, Dexcom G7, etc
  SUPPLIES_TYPE:    "color_mkxmnheg",     // t:slim, Omnipod, etc
  INFUSION_SET_1:   "color_mkxm50f9",
  INF_QTY_1:        "numeric_mkw839ks",
  INFUSION_SET_2:   "color_mkxmx5wk",
  INF_QTY_2:        "numeric_mkwac234",

  // Doctor
  DOCTOR_NAME:      "text_mkxn3wza",
  DOCTOR_NPI:       "text_mkxnkgzg",
  DOCTOR_ADDRESS:   "location_mkxnbt7y",
  DOCTOR_PHONE:     "phone_mkxnv7e5",
  DOCTOR_FAX:       "email_mkxn9af2",

  // Portal notes
  PORTAL_NOTES:     "long_text_mm3evvzj",

  // Subitems (for patient requests)
  SUBITEMS:         "subtasks_mkp0x6n",
};

// Column IDs to fetch for patient data (excludes internal/financial columns)
const PATIENT_COLUMNS = Object.values(COLUMNS);

// The reorder link's columns, read for orders in the app (orders.js). reorder-patient-form writes them.
const ORDER_COLUMNS = {
  REORDER_TOKEN:          "text_mm3kvqxx",
  REORDER_LINK:           "text_mm3khve4",
  PATIENT_ORDER_RESPONSE: "color_mm3kjykc",
};

// "Patient Help Message": the reorder form and the app both write it (monday.js appendHelpMessage).
const HELP_MESSAGE_COLUMN = "long_text_mm3xnb6k";

// Secondary Claims board, read for bills in the app (bills.js). coins-form-payment writes the payment columns.
const CLAIMS_BOARD_ID = "18413019028";
const CLAIM_COLUMNS = {
  dob: "text_mkp3y5ax", phone: "phone_mm1znnww", dos: "date_mkwr7spz", payor: "color_mm3a93ek",
  sendInvoice: "color_mm3x6qe6", status: "color_mm3a5yak",
  token: "text_mm3q55qh", link: "text_mm3qag2c",
  paidAmount: "numeric_mm3q2vpb", paidDate: "date_mm3qxwjs", chargeId: "text_mm3qsjdf", planStatus: "text_mm9k1aq2",
};

// Auth configuration
const AUTH = {
  TOKEN_BYTES: 32,                    // 32 bytes = 64 hex chars
  TOKEN_TTL: 600,                     // 10 minutes for magic link
  JWT_EXPIRY: "30d",                  // 30-day session
  JWT_SECRET_ENV: "JWT_SECRET",       // env var name
  RATE_LIMIT_AUTH: 50,                // 50 during testing, tighten to 3-5 for production
  RATE_LIMIT_AUTH_WINDOW: 3600,       // 1 hour in seconds
};

// Groups
const GROUPS = {
  ACTIVE: "topics",
  NOT_ACTIVE: "group_mkp19fyp",
};

module.exports = { CLAIMS_BOARD_ID, CLAIM_COLUMNS, SUBSCRIPTION_BOARD_ID, HELP_MESSAGE_COLUMN, COLUMNS, ORDER_COLUMNS, PATIENT_COLUMNS, AUTH, GROUPS };
