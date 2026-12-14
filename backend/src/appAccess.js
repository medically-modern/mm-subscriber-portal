// ─── Who may use the iPhone and Android app ───
//
// The app is an experiment beside today's pipeline (Josh, 2026-12-14: "none of this should affect the pipeline today").
// Until APP_ALL_SUBSCRIBERS is exactly "true", only rows named [TEST] can sign in to it or answer an order from it, so
// nothing a real subscriber has is read, written or texted because of the app. The web portal doesn't use this.

const isTestRow = (name) => String(name || "").includes("[TEST]");
const appMayUse = (name, env = process.env) => env.APP_ALL_SUBSCRIBERS === "true" || isTestRow(name);

module.exports = { isTestRow, appMayUse };
