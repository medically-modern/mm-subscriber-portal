# Alerts runbook: mm-subscriber-portal

Every ntfy alert this repo sends ends with a `Runbook:` link to one heading below (§5.134 step 2 in
command-center-test). Each entry has the same parts, so a person on alert duty can follow it, or paste its
**Claude Code** line into a Claude Code session that has the `ntfy` skill.

Service: **mm-patient-portal** (Railway service `mm-patient-portal`, code `backend/`; the subscriber portal pages are `frontend/` and `docs/`). Health: `GET /health` (Redis, the SMS queue, `friday`, `friday_shadow`). It reads ntfy from `NTFY_BASE` (or `NTFY_URL`) and `NTFY_TOPIC`. In the forward it names itself `mm-subscriber-portal`; alerts carry the Railway name.

Until 2026-12-07 this service's only alerts came from the Friday forward (`backend/src/fridayForward.js`, shared
byte for byte with the other services, not edited here), which hands Friday every change Monday accepted from this
service. From 2026-12-07 failures that were only logged alert too (`backend/src/alertWatch.js`, below the Friday
kinds). Alerts are built by `backend/src/alerts.js` through `backend/src/alertFormat.js` (a port of the reference
in command-center-test). No alert names a patient.

**Never, without Josh:** rerun a paid job that failed, write to Monday or production data, text a patient, or
change a Railway variable.

---

## friday-forward-full
- **What it means:** the Friday forward's in-memory queue (changes Monday accepted from this service, waiting to be handed to Friday) is full, so a new one was dropped. Usually Friday is down or slow.
- **Impact:** Friday's copy of the board misses the dropped changes. Monday has every one of them; patients and staff see nothing different.
- **Is it us?** Rarely. Check whether the friday service answers first.
- **Do:** `GET /health` → `friday` (queued, dropped, last error). If Friday is down, see the friday repo's alerts runbook. Friday's own sync from Monday picks up what is missing once it is back.
- **Escalate when:** it repeats for more than an hour, or Friday is up and the queue still fills.
- **Claude Code:** "Read the last friday-forward-full alerts from mm-patient-portal (ntfy skill), check its GET /health friday status and whether friday-mm.up.railway.app answers, and tell me why the queue is full."

## friday-forward-dead
- **What it means:** one change Monday accepted from this service could not be handed to Friday after every retry; the forward gave up on it.
- **Impact:** that one change is missing from Friday's copy until Friday's hourly board check and its Monday load repair it. Monday is fine.
- **Is it us?** Usually Friday (a 5xx, or Friday refusing the write). The error is in the alert.
- **Do:** read the error in the alert and `GET /health` → `friday`. Nothing to fix on Monday. If many arrive at once, Friday is down: see the friday repo's runbook.
- **Escalate when:** several in an hour, or the same error keeps coming with Friday healthy (a write Friday can't take is a Friday bug).
- **Claude Code:** "Read the last friday-forward-dead alerts from mm-patient-portal (ntfy skill) and its Railway logs, and say whether Friday is down or refusing one kind of write."

## friday-forward-auth
- **What it means:** Friday refused this service's key (401/403).
- **Impact:** no change from this service reaches Friday until the key is fixed; the forward waits and retries. Monday is fine.
- **Is it us?** Yes: the key on this Railway service is wrong or was revoked.
- **Do:** `FRIDAY_API_KEY` on mm-patient-portal needs a valid Friday key with write scope. That is Josh's to change; never borrow another service's key.
- **Escalate when:** always; tell Josh.
- **Claude Code:** "Check whether mm-patient-portal's FRIDAY_API_KEY is accepted by Friday (variable names only, never print values) and tell me what Josh needs to change."

## friday-forward-problem
- **What it means:** the Friday forward raised an alert this service's format helper does not recognise (a new alert in the shared `fridayForward.js`).
- **Impact:** read the alert's text; Monday is never affected by the forward.
- **Is it us?** Read the title; then add a kind for it in `alerts.js` (`FRIDAY_FORWARD_KINDS`) and a heading here.
- **Do:** `GET /health` → `friday`.
- **Escalate when:** it repeats.
- **Claude Code:** "Read the last friday-forward-problem alert from mm-patient-portal, find the raise() call in fridayForward.js that sent it, and add a kind for it in alerts.js with a docs/alerts.md entry."

---

The kinds below were added on 2026-12-07 (§5.134 step 4, "fill the silences"). Deduped in
`backend/src/alertWatch.js`: once an hour per route, or once per column and item.

## login-text-not-sent
- **What it means:** a patient asked for a portal login link and RingCentral refused the text. The patient is told it is on its way (by design: the page never reveals whether a phone is known). Once an hour.
- **Impact:** that patient cannot sign in; if RingCentral is down or signed out, no patient can.
- **Is it us?** RingCentral 401/403 = its sign-in (`RC_*`); 5xx = RingCentral. The error is in the alert.
- **Do:** fix the sign-in or wait out the outage; the patient can request a new link.
- **Escalate when:** it repeats the next hour.
- **Claude Code:** "Read the last login-text-not-sent alert for mm-patient-portal (ntfy skill) and find RingCentral's answer in its Railway logs."

## app-bills-failed
- **What it means:** the iPhone or Android app could not list, open payment for, or send a question about a bill: coins-form-payment or Monday could not be reached, or a pay link did not open its own claim. Once an hour per action.
- **Impact:** that patient can't use Bills in the app for now. Nothing is charged by a failure here. The texted pay link still works.
- **Is it us?** coins-form-payment or Monday down, or `BILLING_API_URL` wrong. The error is in the alert.
- **Do:** check `GET /health` on coins-form-payment. To switch bills in the app off, remove `BILLING_API_URL` from mm-patient-portal; the payment page is not affected.
- **Escalate when:** it repeats the next hour, or the error says a pay link opened a different claim (a token is on the wrong row).
- **Claude Code:** "Read the last app-bills-failed alert for mm-patient-portal and find the [bills] lines in its Railway logs."

## app-order-answer-failed
- **What it means:** a patient answered their order in the iPhone or Android app and reorder-patient-form could not save all of it, or could not be reached. Once an hour.
- **Impact:** that order may not be confirmed. The texted link still works, unless part of the answer was saved.
- **Is it us?** reorder-patient-form or Monday down, or `REORDER_API_URL` wrong. The status is in the alert.
- **Do:** check `GET /health` on reorder-patient-form. To switch orders in the app off, remove `REORDER_API_URL` from mm-patient-portal; the texted link is not affected.
- **Escalate when:** it repeats the next hour.
- **Claude Code:** "Read the last app-order-answer-failed alert for mm-patient-portal and find the [orders] lines in its Railway logs."

## login-code-not-sent
- **What it means:** a patient asked the iPhone app for a sign-in code and it was not sent: Monday could not be read, or RingCentral refused the text. The patient is told it is on its way (by design: the app never reveals whether a phone is known). Once an hour.
- **Impact:** that patient cannot sign in to the app; if RingCentral or Monday is down, no patient can.
- **Is it us?** RingCentral 401/403 = its sign-in (`RC_*`); 5xx = RingCentral or Monday. The error is in the alert.
- **Do:** fix the sign-in or wait out the outage; the patient can request a new code.
- **Escalate when:** it repeats the next hour.
- **Claude Code:** "Read the last login-code-not-sent alert for mm-patient-portal (ntfy skill) and find the [login-code] error in its Railway logs."

## login-dob-unreadable
- **What it means:** a patient entered a correct sign-in code, no row on that phone matched the birth date, and a row's DOB on Monday is blank or not a date we can read. Once per item an hour.
- **Impact:** that patient probably cannot sign in to the app until the date is fixed.
- **Is it us?** It is the data: the DOB column of the Subscription item in the alert.
- **Do:** a person enters the birth date on that item as MM/DD/YYYY; the patient tries again.
- **Escalate when:** many items in a day (a date format `parseDob` in `loginCode.js` should learn).
- **Claude Code:** "Read the last login-dob-unreadable alerts for mm-patient-portal and say how many items are affected (item ids only, never the dates)."

## monday-write-dead
- **What it means:** a queued Monday write (`monday-writes`) failed every retry. Its caller had stopped waiting after 15 s and told the patient it was saved ("processing in background"). Once per column and item an hour.
- **Impact:** a change the patient saved (the column in the alert) is not on their Subscription row.
- **Is it us?** Monday refusing the value or down, or `MONDAY_TOKEN`; the error is in the alert.
- **Do:** a person fixes the row from what the patient asked for (Railway logs for `[queue] DEAD LETTER`).
- **Escalate when:** several in an hour.
- **Claude Code:** "Read the last monday-write-dead alerts for mm-patient-portal and find the Monday errors in its Railway logs (read-only)."

## patient-change-failed
- **What it means:** a patient's profile update (all or some fields), note, pause or request failed and they saw an error. Once per route an hour.
- **Impact:** if the patient doesn't try again, the change or request never reaches the team.
- **Is it us?** Usually Monday or Redis (the write queue); the error or the failed field names are in the alert.
- **Do:** check Monday's status and `GET /health`; fix the cause.
- **Escalate when:** it repeats the next hour, or on pause / request (a patient asked for something).
- **Claude Code:** "Read the last patient-change-failed alert for mm-patient-portal and find the error in its Railway logs."

## process-crashed
- **What it means:** an uncaught exception or unhandled promise rejection; the process exits 1 as Node always did and Railway restarts it.
- **Impact:** requests in flight were dropped (a save or a sign-in).
- **Is it us?** Yes: a bug, or Redis down.
- **Do:** read the stack in Railway's logs; check `GET /health` after the restart.
- **Escalate when:** it repeats (a crash loop).
- **Claude Code:** "Read the last process-crashed alert for mm-patient-portal, find the stack in Railway's logs and propose a fix."

## started-without-settings
- **What it means:** at startup a required variable was unset (names in the alert): `MONDAY_TOKEN`, `JWT_SECRET`, `REDIS_URL`, `RC_SERVER_URL`, `RC_CLIENT_ID`, `RC_CLIENT_SECRET`, `RC_JWT`, `RC_FROM_NUMBER`.
- **Impact:** patients cannot sign in or save changes until it is set.
- **Is it us?** Yes: a Railway variable is missing.
- **Do:** tell Josh; only he changes Railway variables.
- **Escalate when:** always.
- **Claude Code:** "Check (names only, never values) which required variables mm-patient-portal is missing."
