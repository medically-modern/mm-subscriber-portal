// ─── Who may use the iPhone and Android app ───
//
// The app is an experiment beside today's pipeline (Josh, 2026-12-14: "none of this should affect the pipeline today").
// Until APP_ALL_SUBSCRIBERS is exactly "true", only two kinds of row can sign in to it, answer an order or pay a bill:
//   - rows named [TEST]
//   - the patients whose Patient UID is in APP_ALLOWED_UIDS (a Railway variable, comma separated). By UID, never by
//     name: two people can share a name. Never written here: this repo is public.
// Nobody else's data is read, written or texted because of the app. The web portal doesn't use this.

const isTestRow = (name) => String(name || "").includes("[TEST]");
const allowedUids = (env) => new Set(String(env.APP_ALLOWED_UIDS || "").toLowerCase().split(/[\s,]+/).filter(Boolean));
const isAllowedUid = (uid, env = process.env) => Boolean(uid) && allowedUids(env).has(String(uid).trim().toLowerCase());

/** uid: the signed-in patient's, also when the row is one of their claims (bills.js has already matched it to them). */
const appMayUse = ({ name, uid }, env = process.env) => env.APP_ALL_SUBSCRIBERS === "true" || isTestRow(name) || isAllowedUid(uid, env);

module.exports = { isTestRow, isAllowedUid, appMayUse };
