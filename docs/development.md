# Development

Python uses its standard library and the macOS Security framework. JavaScript uses native ES modules without a bundler. No package installation is required.

Run `npm test` for the automated suites. See [testing and previews](testing.md) for commands, synthetic fixtures, shared harnesses, and manual validation.

## Extension modules

Chrome entry points and `popup.html` stay at the extension root. `popup/` contains toolbar controllers, rendering, and styles; `inline/` contains on-page controllers, views, and coordination; `shared/` contains transport, polling, freshness and URL rules, field handling, and presentation helpers used across surfaces.

| Area | Owner |
| --- | --- |
| Startup and transport | Root entry points, `background.js`, `shared/companion-client.js`, `inline/inline-client.js` |
| Toolbar | `popup/` controllers, views and styles |
| On-page suggestions | `inline/` picker/link controllers, views, policies and positioning |
| Page coordination | `page-coordinator.js`, modal mounting, mutation inspection and recipient/step detection |
| Shared rules | `shared/` polling, scan scheduling, timing, link URLs and presentation |
| Field detection and filling | `shared/code-fields.js`; `runCodeFieldAction()` dispatches detection, filling, and context-text reads and stays self-contained for Chrome injection |

### Request contract

The inline request field is `mailType`; native requests use `action`. Mail types and result keys are `codes`, `confirmationOrSignInLinks`, and `passwordResetLinks`. Responses include `scanPending`; requests with `collectOnly: true` collect existing workers and cached results without starting scans. Update the companion and extension together when changing this contract.

`confirmationOrSignInLinks` includes account/email confirmation, activation, sign-up, and sign-in links. These actions share one category; password reset links remain separate.

Failed native responses include `ok: false` and a display message in `error`. Unsupported requests also include `errorCode: "unsupportedRequest"`; the client uses this identifier to show companion update guidance independently of the message wording.

### Polling lifecycle

Automatic checking runs in two-minute windows. Code suggestions normally check two seconds after each response; link cards and the popup check about every eight seconds. Pending scans are collected every second, while full checks continue at the normal interval so healthy accounts can discover new mail.

Code-picker mounting starts a new checking window, including remounting the same step after a hidden tab returns or an offscreen field becomes visible. Its freshness cutoff stays unchanged for that step. Link-card remounting retains the existing deadline, including time spent hidden. Explicit retries, resends, and new verification steps start new windows; popup manual checks also renew the window.

[Scan scheduling](../extension/shared/scan-schedule.js) decides between collection and full checks and supplies the next delay. Call `beginRequest()` once per request to get the `collectOnly` option. Starting a full check advances the next full-scan time. [Polling lifecycle](../extension/shared/polling-lifecycle.js) owns timers, deadlines, response invalidation, and queued retries:

- Scheduling requires an explicit delay. Cancelling a timer retains the polling deadline.
- Ending the polling window clears its timer and deadline; invalidating inline checks also invalidates active response bookkeeping. Neither cancels companion workers.
- A retry during an active check invalidates its response and queues another check. The inline check token controls whether a response can be applied and whether completion starts a queued retry.
- The inline lifecycle owns its scan schedule: `restart(check)` renews the deadline and runs or queues the check; `invalidateChecks()` also clears pending-scan bookkeeping. Each controller retains its own step and result rules.
- The [popup controller](../extension/popup/popup-controller.js) tracks its active request with a token and closes its native session when resetting a check.

Popup account saving, account removal, and result selection share one busy state that disables save, account setup, check, removal, and result controls. Completed selections remain disabled until a manual check or account-list update; code results also stay disabled without an HTTPS target page. Saving cancels scheduled checks and invalidates pending responses so inbox results cannot overwrite connection feedback. Successful saving immediately checks the updated account list; failed saving resumes the previous polling window only if it is still open.

When automatic popup checking ends, its completion message retains the latest unresolved mail-check error or account warning. A successful check clears errors and updates account warnings; a new checking window starts with no retained issue.

## Companion modules

`host.py` frames and dispatches native requests. `account_scan_manager.py` owns
one state record per account containing its session, pending scan, cached results,
and warning; `inbox_session.py` owns IMAP connections and discovery.
Code and link extractors share MIME/visible-HTML traversal in `email_content.py`.
`keychain.py` handles credentials, `errors.py` defines user-facing errors, and
`install.py` installs or removes runtime modules and shares the account lock
location with the host through `install_paths.py`.

Each native-host process has its own thread pool with up to four concurrent account scans. Background sessions for each mail type and the popup use separate native-host processes, so this is not an application-wide limit. The scan manager waits up to 250 ms for worker futures before collecting completed results and reporting pending work. Later polls collect that work without overlapping scans for the same session. Collection polls do not rescan accounts that already finished. Cached results expire after ten minutes. Removing an account or changing credentials or mail type discards its results immediately and closes its connection after any active worker finishes.

Account failures remain visible through collection polls and pending retries until that account completes a successful scan. When all accounts have warnings, checks return those warnings while any scan is pending and report an error once all scans settle. Removing an account, changing credentials or mail type, or closing the manager clears its retained failure.

Each worker uses a 25-second scan budget, applying the remaining budget to blocking IMAP reads with a maximum socket timeout of 15 seconds. Session requests have a 35-second companion watchdog; account setup allows 60 seconds for login and Keychain access. A watchdog disconnects the native port, clears the pending request, and allows retry. Account status, saving, and removal each use a one-off native port so they can also be disconnected on timeout.

Background sessions close after 15 seconds without a new check. The popup reuses its session while open. Requests of the same mail type share an in-flight native request when it can satisfy both. A full check arriving during a collection-only request queues behind it. Separate sessions per type prevent one request from consuming another type’s results.

### Inbox scan invariants

[InboxSession](../companion/inbox_session.py) downloads eligible bodies in descending UID order in batches of five. It processes every returned body before returning a batch's results; empty batches continue within the scan budget. Deferred bodies share a queue with new arrivals. Before downloading, the scan drops bodies older than ten minutes and keeps at most the 30 highest UIDs. Once there are results from five distinct senders, the scan also drops queued bodies at or below the oldest of those five results, comparing arrival time and using UID to break ties.

Initial discovery inspects the newest 30 inbox messages; incremental discovery retains up to 30 newly arrived message UIDs at a time. Messages whose reported `RFC822.SIZE` exceeds 1,000,000 bytes are excluded, including messages whose attachments push the total above that limit. These limits can omit otherwise recent verification mail.

Missing or incomplete metadata rows and missing bodies are retried within the discovery limits. Initial discovery remembers processed bodies, including messages without results, so retries advance rather than repeatedly downloading the newest batch. Discovery progress and body completion are tracked separately; retry state clears when discovery completes or the connection closes.

Each inbox retains the union of its five newest results and the newest result from each of five distinct senders, giving at most nine results. Cached results expire after ten minutes. Each check reloads credentials. Removed or changed accounts lose their cached results immediately, and an in-flight worker closes its connection when it finishes.

## Detection and freshness rules

Freshness cutoffs depend on the verification attempt:

- The code picker starts with a ten-minute window in a fresh document. Initial link detection also accepts mail from the last ten minutes.
- Subsequent code steps, including those after a URL change within the same document, allow mail delivered up to five seconds before the step appeared.
- Changes to an existing link step’s panel, recipient, or purpose use the next whole second as the cutoff, excluding mail delivered just before or during the change.
- Resending clears older suggestions. Yahoo arrival timestamps have one-second precision, so on-page suggestions skip emails dated in the same second as the resend click. The popup can show recent emails excluded by that rule.

The code picker keeps the newest code per sender and account. Seen and excluded message IDs retain arrival timestamps and are pruned during checks and page synchronisation once they fall outside the ten-minute freshness window.

- Codes are numeric, 4–8 digits, directly labelled by common English instructions such as “Your code is”, “Security code:”, or “Sign in to Indeed with code:”. Emails with multiple candidate codes are omitted.
- Code fields must be ordinary inputs or common split-digit forms on HTTPS pages with verification-related labels or attributes. A generic “code” label needs nearby email/sign-in instructions. Coupon and promo fields are excluded; unlabelled fields and unusual widgets may not work. On-page suggestions and popup fills operate only in the top-level document; forms inside iframes are unsupported, including same-origin iframes.
- Link cards automatically recognise common English waiting prompts in short visible panels, including “Use the verification link sent to your email address” and “To continue, click the link sent to [email address]”. Newsletter screens are excluded.
- Confirmation links require instructions such as “Verify email”, “Confirm account”, “Activate account”, “Sign up to KeenTools Cloud”, or email sign-in actions such as “Sign In to Outlier” and “Log in”; sign-up/sign-in help, newsletter and mailing-list labels and password-reset subjects are excluded. Reset links require instructions such as “Reset your password”, “Change your password”, or “Password reset”; help/support links and negated reset instructions are excluded.
- Both link types accept labelled HTML links or URLs immediately preceded by instructions in visible HTML text or in a plain-text part. Qualifying URLs from HTML parts take precedence over URLs from plain-text parts. Only supported HTTPS URLs are accepted. Attachment content and messages with multiple distinct qualifying URLs in the selected format are omitted.
- The shared HTML visibility filter skips scripts, styles, templates, and elements marked with `hidden`, `aria-hidden="true"`, or inline `display: none` / `visibility: hidden`, together with their descendants. It does not evaluate stylesheets or other hiding techniques, so CSS-class-hidden codes and links can still qualify. Plain-text alternatives are evaluated independently.
- Extraction runs locally without AI or visiting links. It does not authenticate senders or match results to the current website. Link details show the link domain; redirects and subsequent steps are handled by the website. Unusual wording, other languages, alphanumeric codes, and older emails may not appear.

### Verification step identity

Link-step identity tracks the panel, email purpose, and recipients in delivery instructions. Incidental status text and countdowns retain results and the polling deadline; panel replacement, recipient changes, purpose changes, navigation, and explicit resends start new attempts.

Supported split-digit groups use a stable labelled anchor so moving focus between digits preserves suggestions; selecting a separate group starts a new attempt. Filling rediscovers fields rather than trusting cached hints.

Code-step tracking identifies email recipients (including masked addresses) in nearby code-delivery instructions. Recipient changes, field changes, navigation, and explicit resend clicks start new attempts. Incidental status messages, resend countdown ticks and completion, including parenthesised countdowns, retain valid codes. An incomplete context retains the last known recipient identity.

An identical detached input replaced inside the same unchanged context retains unused codes and their original freshness cutoff; fills validate the replacement input. Split-code filling follows box replacements only within the original group container and form owner. Removing that container or form stops the fill instead of redirecting later digits to another widget.

Controls explicitly requesting only SMS, text messages, or phone delivery do not restart email checking. Resend controls belong to their owning form or task panel, so another form cannot invalidate active email results. Standalone resend controls beside a panel remain supported.

## Page detection and performance

Scroll and resize reuse cached field and page-control candidates and position the picker on the next animation frame. The picker tries below, above, and beside the field to avoid covering inputs, buttons, and links; when every position overlaps controls, it chooses the smallest overlap.

Relevant DOM mutations refresh discovery. Field detection supplies context roots for both generic code matching and step tracking. Code inputs can use HTML labels, `aria-label`, or an accessible name assembled from `aria-labelledby` references; changes to referenced labels refresh detection.

Hidden documents skip mutation dispatch and invalidate candidates for rediscovery when visible. Hiding stops new on-page mail requests; existing companion workers can finish.

Native modal dialogs take precedence over background forms. Their inputs use a separate discovery scope, and both suggestion types mount inside the modal rather than in the inert background. The active dialog is selected from focus or its viewport backdrop, rather than DOM order, including when multiple dialogs are open. Modal suggestions use manual popovers to keep viewport positioning and escape dialog transforms or clipping. Dialog opening and closing refresh detection.

See [detection and freshness rules](#detection-and-freshness-rules) for step identity, recipient changes, resend scope, and field replacement behaviour.

| Inspection | Node budget | Text budget | Exhaustion behaviour |
| --- | --- | --- | --- |
| Mutation batch, either controller | 500 across the batch | 10,000 code units across the batch, including current and previous character data | Queue a coalesced discovery scan: 150 ms for codes, 250 ms for links. |
| Code-step context | 500 across all context roots | 10,000 code units across all context roots | Retain the last known recipient identity. |
| Generic code-field context | 500 per context root | 10,000 code units per context root | Skip the incomplete root; explicit field hints remain supported. |
| Link panel, before layout/text extraction | 500 per panel | 10,000 raw code units per panel | Skip the panel, including an oversized body fallback; continue with later panels. |
| Rendered link-panel text | — | 2,500 code units per panel after trimming outer whitespace; internal whitespace counts | Skip the panel before classifying confirmation or reset purpose. |

Mutation and code-context inspection read individual text nodes without aggregating element `textContent` or querying unrestricted descendants. Attribute subtree traversal is deduplicated per target within a mutation batch; each attribute record still receives its own policy check. Code-context reads skip hidden content, scripts, styles, and templates and reuse each root within a discovery or fill. See [mutation inspection](../extension/inline/mutation-inspection.js), [code-step context](../extension/inline/code-step-context.js), and [field handling](../extension/shared/code-fields.js).

The shared mutation inspector charges character-data records against the same node budget as subtree traversal. Field discovery reuses input hints and code classifications within each pass; filling clears these and context-text matches after every write so page handlers cannot leave later digits using stale labels or instructions.

[Link-panel detection](../extension/inline/email-link-step.js) bounds traversal before layout or `innerText` reads. It skips descendants of elements with the `hidden` attribute, scripts, styles, and templates. CSS and `aria-hidden` are not inspected for this budget, so their concealed content can still exhaust it.

## Installation identity and updates

See [how to update an existing installation](setup.md#update-an-existing-installation).

Expected extension ID: `ggmcbkkmgcdiimnpkekakaegmclkgkjj`.

The extension key, native-host identifier `local.yahoo_code_fill`, Keychain service/account identifiers, and installation directory `~/Library/Application Support/Yahoo Code Fill/` stay stable so updates retain saved credentials and Chrome registration. Their Yahoo names are storage identities, not product branding. The original single-account Keychain record remains readable to avoid stranding existing app passwords.

Yahoo is the only connected provider. Supporting another provider requires its own connection implementation.
