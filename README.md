# RBE API (reconstruction)

This Express server restores key endpoints used by the frontend while the original backend is being recovered.

## Run

```powershell
cd C:\Dev\RETROBUS_ESSONNE\interne\api
npm install
npm start
```

Default port: `4000`. Configure via `.env` with `PORT=4000` if needed.

## Quick Test

```powershell
# Health
Invoke-RestMethod -Uri http://localhost:4000/health

# Login
$login = Invoke-RestMethod -Uri http://localhost:4000/auth/login -Method POST -Body (@{ email='admin@rbe.test'; password='test' } | ConvertTo-Json) -ContentType 'application/json'
$token = $login.token

# Me
Invoke-RestMethod -Uri http://localhost:4000/auth/me -Headers @{ Authorization = "Bearer $token" }

# Vehicles
Invoke-RestMethod -Uri http://localhost:4000/api/vehicles -Headers @{ Authorization = "Bearer $token" }
```

## Endpoints (selection)

- Auth: `POST /auth/login`, `GET /auth/me`
- Flashes: `GET /flashes`, `GET /flashes/all`, CRUD under `/api/flashes`
- Retro News: `GET /api/retro-news`, `POST /api/retro-news`
- Notifications: inbox & preferences under `/api/notifications/*`
- Vehicles: `GET /api/vehicles`, usages, maintenance, service schedule
- Finance: stats, bank balance, transactions, scheduled-expenses, expense-reports

## RetroMail connection errors

Opening a message fetches its envelope, MIME structure and bounded text parts
(1 MiB plain text / 5 MiB HTML), never its full source or attachment buffers.
IMAP `download` decodes text transfer encoding/charset with a byte limit before
buffering. Oversized HTML is not returned as broken markup: the UI shows text,
a truncation notice and an authenticated download of the original EML.

Attachment metadata contains the mailbox, message UID and MIME part number.
`GET /api/mail/attachment/:id/:part?folder=...` streams the requested file from
the authenticated user's IMAP session with backpressure; `part=source` downloads
the original EML. Preview, download and forwarding load attachments on demand.
Whole-message forwarding loads every attachment sequentially and fails explicitly
if any is unavailable instead of silently omitting it. Referenced embedded CID
images load automatically in the reader through authenticated attachment downloads,
one at a time to avoid concurrent IMAP connections. Browser blob URLs are released
when leaving the message; image buffers are never embedded in the API JSON.
There is no informational banner for inline images; the truncation notice is
reserved for messages actually exceeding the text limits.
No message or attachment is deleted or modified by downloading.

The frontend no longer allocates unreleased blob URLs for every attachment on
each render. Manual download URLs are created only on click and revoked afterwards.
Sent-folder listings fetch selected headers rather than full message sources.

Messages with multiple attachments offer "Télécharger toutes les PJ en ZIP".
The authenticated `/api/mail/attachments/:id/zip?folder=...` endpoint streams a
ZIP using `archiver`, reading one IMAP attachment at a time with backpressure.
Names are flattened, made filesystem-safe and deduplicated case-insensitively.
Inline attachments are included, just like the attachment list. No source file
is removed. A missing file or interrupted stream aborts the archive rather than
silently returning a ZIP with missing entries. The browser downloads the ZIP
only after its response completes. Deploy API dependencies from the updated
lockfile together with the frontend; no migration is needed.

Every ImapFlow client is created with an `error` event listener before connecting.
Socket errors are logged and close only that IMAP connection, rejecting pending
commands instead of becoming an unhandled EventEmitter error in the API process.
Cleanup logs logout failures and always closes the socket without replacing the
original operation error. This applies to reading, listing, unread counts,
connection checks, sent copies and mailbox actions.

Cancelling an email read in the browser also closes its server-side IMAP
connection. Decoding errors return an explicit read failure, not a successful
placeholder message. The reader displays the API error and offers a retry.
If the hosting process still restarts, inspect its termination logs to distinguish
IMAP errors from memory exhaustion or infrastructure restarts.

## Session connectivity

The frontend shared API client, login, session validation/refresh, profile requests
and CSRF requests use `src/lib/apiBase.js`: same-origin `/api` through the Vercel
rewrite in production, `VITE_API_URL` in development. Explicit `/api` URLs pointing
to the configured API are normalized by the CSRF client too. Other absolute URLs
are unchanged. This keeps RetroMail and session checks on the same production
route without repeated cross-origin fallback warnings. The proxy still depends
on Railway and PostgreSQL availability; it does not cure an upstream timeout.

The frontend distinguishes rejected credentials (401/403) from network failures,
timeouts and server errors. Temporary failures keep the stored credentials,
show a warning and do not trigger refresh-token requests or logout. Concurrent
session checks and token refreshes are coalesced; automatic retries are throttled
for 30 seconds after a failure. Manual retry and the browser `online` event bypass
that delay. Retaining credentials does not validate a session or grant API access.

Both `https://www.retrobus-interne.fr` and `https://retrobus-interne.fr` are already
allowed by the API CORS middleware. Missing CORS headers alongside connection
resets can come from an unavailable upstream or a hosting error response. Check
Railway service/startup logs and network availability before changing the origin
allowlist; frontend error handling cannot restore an unavailable API.

## Expense report attachments

Receipts and transfer proofs are stored as bytes in PostgreSQL
(`finance_expense_attachments`), not in server memory or ephemeral upload folders.
Creating a report and storing its receipt is atomic; accepting a transfer proof
and marking the report paid is also atomic. A database failure returns an error,
never a memory-only success. `npm run backup:full` includes these bytes as base64,
and `restore-backup.mjs` restores them without overwriting existing archives.
Database snapshots must also include this table. The backup command fails rather
than silently omitting this table if it cannot be read.

Apply `20261216130000_persist_expense_attachments` with `npx prisma migrate deploy`
and regenerate Prisma before deployment. The existing NDF schema initializer
also creates the table if necessary. Only attachment download routes read bytes;
report lists contain metadata only.

The authenticated `/api/finance/expense-reports/:id/attachment` route is available
to the depositor and NDF managers. The `/transfer-proof` route remains manager-only.
The frontend loads files with the API origin and bearer token, showing PDFs/images
in a modal with a download action rather than opening a relative `/uploads` URL.

Before removing an old server or its uploads, run from the API directory:
`node scripts/archive-expense-attachments.mjs` for a read-only inventory, then
`node scripts/archive-expense-attachments.mjs --apply` to archive available legacy
files into the database. Existing originals are never removed. Downloading a
legacy file also archives it before serving it. Missing originals are reported
explicitly and require recovery from an upload backup or the depositor; database
metadata alone cannot reconstruct a lost file.

Validate with `node --test tests/expenseAttachments.test.js`.

### Returning a report for correction

The depositor page at `/dashboard/ndf` uses the shared MyRBE layout and mobile
navigation. Reports appear as cards below the `xl` breakpoint and as a table on
larger screens, with the same receipt and correction actions in both views.
Creation and correction dialogs use the full screen on phones; the creation
wizard shows a compact progress indicator with the current step's label.
Status badges and totals share status normalization: `paid`, `PAID` and legacy
`reimbursed` reports all contribute to the reimbursed amount. Legacy report type
labels are also normalized for display. Previous return reasons remain visible
as neutral history once a report is no longer returned or refused.

NDF managers can return pending or approved/unpaid reports with a required reason
(maximum 2,000 characters). `returned` is separate from a final refusal (`closed`).
The depositor sees the reason and can correct the type, description, amount, date,
notes and optional receipt in "Corriger et renvoyer". Submitting
`POST /api/finance/expense-reports/:id/resubmit` atomically returns it to `open`.
Only its owner can resubmit, and only while the report is still returned/unpaid.
The last return reason remains visible after resubmission.

A replacement receipt archives the previous bytes under a unique
`receipt-history-*` kind rather than deleting them. Apply
`20261216131500_expense_receipt_history` before using replacements.
All versions are included in the existing attachment backup/restore.
Paid reports are locked; legacy status routes use the same manager/transition
checks instead of changing memory-only state.

## Installment documents

Finance > Echeanciers > Nouvel echeancier opens a three-step editor: parties,
dated installments, then payment terms/conditions and a sandboxed HTML preview.
The quote header is reused, with the same two logos and print/PDF helper.
The printable layout reduces spacing automatically from 10 installments onward,
targeting 15 installments on one A4 page with short payment terms and conditions.
Long conditions and larger schedules continue onto additional pages without
clipping content or reducing the text size.
The original recurring-operation form remains available.

Apply `20261215160000_add_installment_plan` using `npx prisma migrate deploy`,
then run `npx prisma generate` before restarting the API. The nullable
`scheduled_operations.paymentPlan` JSON stores version 1 of the entire editable
document (parties, reference, total, dates, amounts, payment instructions and
conditions). Existing rows and payment histories are not migrated or replaced.
POST/PUT `/api/finance/scheduled-operations` accepts `{ paymentPlan }`; the server
derives the accounting fields, never trusting client-supplied balances.
Storage errors are explicit, not acknowledged with an in-memory-only success.

The frontend keeps its own pure validation/monthly-split module in
`Interne/src/lib/installmentPlan.js`, matching the API rules in
`src/lib/installmentPlan.js`. Keep both implementations aligned when changing
these rules; parity tests cover calculations, normalization and rejected input.
Frontend builds (including Vercel) do not require the API submodule.
The server still validates all incoming plans independently and imports no
frontend or browser dependencies.
The Vite development proxy excludes this one source-module URL from `/api`
forwarding; actual API requests continue to use the configured proxy.

Creation does not record any payment. New-document payments update their balance
atomically in a serializable transaction; overpayments are rejected. Once a
payment is recorded, amounts/dates cannot be edited, but text and conditions can.
The next outstanding row is derived from cumulative recorded amounts, preserving
overdue dates instead of moving them into the future. Deleting a payment restores
the corresponding balance without deleting the agreed schedule.

Validate with `node --test tests/installmentPlan.test.js` from the API directory.
Browser checks use simulated API responses; no production payment is necessary.

## Public news URLs and media

Public news responses include the unique title-based `slug`. Both
`GET /public/news/:slug` and old article IDs resolve published articles only.
The public website redirects old ID links to the title-based URL and renders
attached images, videos and documents in addition to the Markdown body.

Apply migration `20261212120000_add_public_news_media` with
`npx prisma migrate deploy` and regenerate the client with `npx prisma generate`
before restarting the API. New public-news uploads (50 MB maximum) are stored
as binary data in PostgreSQL, not on Railway's ephemeral disk. No Railway
volume or external storage credentials are required. Include `PublicNewsMedia`
in database backups and monitor database size, especially for videos.

Public URLs remain `/uploads/public-news/:filename`. Existing disk files keep
working, but must be imported into the database before the next redeployment
to become durable. Run `node import-public-news-media.mjs` on the old API
instance, or pass an explicit directory containing restored media files.
The import preserves filenames/URLs, skips already imported files, never
deletes originals and exits with an error on storage failure.
Missing files cannot be recreated from their URLs: restore
a backup or upload the originals again and update the article's cover,
attachments and Markdown links. RetroActus storage is unchanged.

## Vehicle fuel readings

Apply `prisma migrate deploy` and regenerate the client with `prisma generate`
before restarting the API. Migration `20261211180000_add_vehicle_fuel_reading`
adds the nullable reading date and mileage; existing fuel levels are retained.

`PUT /api/vehicles/:parc/fuel` (also `/vehicles/:parc/fuel`) accepts
`fuel` (0-100 percent), `mileage` (non-negative odometer reading), and
`fuelRecordedAt` (`YYYY-MM-DD`). It updates only the fuel reading and odometer,
never `caracteristiques`. The vehicle list returns the saved level, reading
date and `fuelMileage`. Technical characteristics remain editable in the
dedicated vehicle page, not in the RetroBus fuel dialog.

Quote preparation stores an independent fuel snapshot in `pricingData.trip`.
Capacity (L), consumption (L/100 km), starting percentage and the complete
distance including the depot return determine the forecast. The minimum
arrival reserve is 25% of capacity:

- consumption = distance * consumption per 100 km / 100;
- top-up = max(0, consumption + capacity / 4 - available fuel);
- if the top-up exceeds free tank capacity, refuelling en route is required.

The quote never changes the vehicle's recorded fuel. Changing vehicles clears
capacity and consumption so another vehicle's assumptions are not reused.
Missing readings are not treated as empty tanks.

## Notes

- Museum team (`GET /api/museum/team`) is derived from the members directory
  and volunteer access accounts. Linked accounts (or matching emails) are shown
  only once. Names and contact details always come from the directory; only
  museum roles, skills and availability remain in workspace `staff` records,
  linked by `memberId` or `userId`. Unlinked legacy/demo records are retained
  but not displayed, and no demo staff is seeded. The team refreshes on opening
  the museum and with "Synchroniser l'annuaire"; failures are visible with retry.

- Museum planning is a dated weekly person/day grid. Assignment labels and
  colors are saved in the `planning-labels` workspace section; blocks remain
  in `planning`. Existing weekday-only assignments recur every week without
  rewriting them. Dated recurrences have optional end dates. Editing/deleting
  a recurrence affects the whole series. Hours sum individual same-day shifts
  (breaks excluded; overlaps are warned about on the selected date, not deducted).
  No automatic demo planning is created when the list is empty.
  Each cell's menu supports copying all shifts, replacement pasting to another
  person/date, and duplication to selected dates (including outside the current
  week). Ctrl/Cmd+C and Ctrl/Cmd+V apply to the focused cell; the internal
  clipboard lasts until the planning component is closed. Copies are dated
  one-off shifts, retaining times, labels, tasks and zones, never recurrence.
  `POST /api/museum/workspace/planning/copies` accepts a UUID `requestId`,
  `records` array and `mode: "replace"` from the current frontend. Missing mode
  preserves additive behavior for older clients. Replacement deletes dated
  blocks in the target cells, but only adds `excludedDates` to recurring
  series, leaving their other occurrences unchanged. It saves the whole batch
  in a transaction; retries with the
  same request ID return existing copies without adding duplicates. The frontend
  retains that ID after a failed request until a successful retry, while open.
  The response includes the complete `planning` snapshot so deleted shifts and
  recurrence exceptions are reflected immediately, including after a retry.
  Labels and individual shifts can have `kind`: `work`, `break`, or `rest`.
  A shift without its own kind follows the label. Legacy PAUSE/REPOS labels
  (or tasks without a label) default to break/rest. Break and rest blocks stay
  visible but contribute zero worked minutes; they do not subtract from
  overlapping work blocks. Copy/paste preserves the shift kind and label.
  The compact grid shows label and hours on two lines per block; zone and task
  remain available on hover and in the edit drawer.
  The cell menu also offers "Echanger les creneaux": choose another date/person
  and preview both days. Entire cells are swapped, including break/rest blocks;
  an empty destination moves the source day. Cross-person swaps require the
  manager to confirm both people's agreement (no approval notification flow).
  `POST /api/museum/workspace/planning/swap` accepts a UUID `requestId`, `source`
  and `target` (`personnel`, `date`), `agreed`, and `expected.source/target`
  snapshots of the displayed blocks. The server rejects stale previews (409)
  and swaps both cells atomically, excluding only those dates from recurring
  series. A `planning-swaps` receipt records the operator, agreement and time,
  so a retry cannot swap the cells back, even after later edits or deletions.

- Museum workspace responses always expose the database record ID, even when
  legacy JSON data contains a demo `id`. Reload the Museum page after deploying
  this fix before editing existing records; no data migration is required.
  Loading failures no longer display unsaved demo records as actionable data.

- AG QR links (`/ag/rejoindre?code=...`) require login and retain the session
  code through the login redirect. Joining refreshes the session status and
  displays either the waiting screen or the open ballots. Failed status
  requests are visible with a retry action.

- Route address inputs offer "Enregistrer ce lieu": a dialog shows the address
  and asks for a name in the shared address book. Enter submits; failed saves
  retain the name for retry, and saved addresses show "Dans le carnet".

- In vehicle administration, an insurance PDF without validity dates is shown
  as incomplete, not missing. Dates must be entered separately; they are not
  extracted from the PDF. The saved attachment remains downloadable, and the
  summary refreshes after saving without changing the selected tab.

- Data is stored in-memory for now; persistence will be added via Prisma.
- Uploads saved under `uploads/` are served via `GET /uploads/<filename>`.
- CORS whitelist includes production and local dev origins.
