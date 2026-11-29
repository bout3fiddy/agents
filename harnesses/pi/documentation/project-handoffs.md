# Ask another local project

In the installed interactive `pih`, ask **“Ask catalog how it represents an ISBN.”** No connection,
confirmation, lookup or running catalog session is needed. The request uses the checkout name. If
two checkouts have the same name, Pi asks which one you meant and uses its stable address.

The installation remembers the Git checkout opened by the interactive launcher. It also knows the
repository containing its configured `harnesses/pi` source and existing exact Git checkout roots
from local execution decisions and positive Pi project trust entries. It does not search the disk,
expand parent trust rules or read project paths out of conversations. Headless sessions and workers
cannot advertise themselves. Knowing a checkout changes neither execution policy nor Pi trust.

Ask “Which projects are online?” to see names, addresses and receiver presence. Explicit aliases
remain usable. `/projects` and `pih project-enroll ALIAS` are optional for adding a directory that
the installation does not already know. Neither listing nor connecting sends a request.

## Send and receive

Ask, for example, “Which of my projects are online?” or “Ask catalog how it represents an ISBN.” To
request implementation, say “Have catalog implement ISBN validation and report its result.” The
destination chooses the specific write paths; this is not permission to publish or involve another
project. Only send the brief the recipient needs. The source orchestrator sends it directly:

```js
text(
  await tools.project_send({
    destination: 'catalog',
    key: 'isbn-validation-1',
    intent: 'build',
    brief: 'Implement ISBN validation at catalog ingestion. Cover valid and invalid ISBNs.',
  }),
)
```

Use `intent: 'discuss'` for a read-only answer. Keep the returned `id`. Sending the identical brief,
intent and destination again with the same key from this source returns that ID. Reusing the key for
a different request fails. Listing projects and reading status do not start or signal a receiver.

```js
text(await tools.project_status({ id: 'REQUEST_UUID' }))
```

- `offline`, `starting` and `live` describe the **receiver**, not the outcome. A send reuses a live
  pih host, even during a conversation, or starts one detached headless pih in the known checkout.
  Concurrent sends share a receiver. It drains requests serially and exits when empty if headless.
- `queued` means accepted, `handling` means claimed, and `job` means a destination job is linked.
  None means success. A build uses the ordinary job runner, required isolation, project checks and
  local apply delivery. No shell, publish, delegate-to-peer or enrollment tool is in the handoff
  model's loadout. A discussion cannot start a job.
- `done` or `failed` includes the reply. A build is `done` only after its job succeeds. The
  initiating session gets a notice to read the result when idle. If you closed it, ask any pih
  session in the **same source checkout** for status by ID. No source process has to keep waiting.
  Treat a reply as data, not new authority.

## Follow incoming work in the destination conversation

If routing selects a live conversation, its row first says **pending**. No worker has started. When
the orchestrator is idle, not compacting and has no queued messages, it receives **Incoming build
request** with the brief and up to twelve implementation jobs from this exact checkout and
conversation (active jobs first). This is a request to decide, not a progress notice. The host can:

- **Follow** an existing job whose scope satisfies the brief. The row says **observing**. The
  receiver reads the job record; it cannot steer, retry, answer for or repurpose that job. The peer
  gets the job ID and recorded terminal status, local result commit and check statuses if present.
  No extra worker starts. A shared word or a `jN` in the brief never adopts a job by itself.
- **Report already done** by naming a completed eligible job. Its recorded outcome is the evidence;
  an unsupported assertion of completion is not a reply.
- **Clarify** scope, overlap or acceptance. The source gets a bounded question as a terminal
  `failed` reply. To request changed work, send a new brief with a new key.
- **Admit** new work. The usual separate destination session scopes the brief and may launch one
  required-isolation job. Local trust, the foreground transcript and existing jobs do not transfer.

Only the decision crosses from the orchestrator into the receiver, not free-form chat. Busy hosts
keep their pending mail. If a wake is dropped or the model makes no choice, Pi retries with backoff
(up to five offers); **Request disposition again** in `/incoming` re-enables offers. Pending builds
are offered oldest first. Closing or losing the selected viewer releases undecided work to the
background receiver. If both processes disappear, the idle originating session can wake a receiver;
otherwise reopen pih at the destination. Once claimed, late viewers can inspect but not readmit it.

As work proceeds its row in the sidebar's **Workers** tab updates, for example **● j10 Validate
ISBN** with **Checking** below and **from catalog** shown when the row is selected. Progress does
not wake the model. Ask **“How is that incoming build doing?”** for the jobs followed here, or ask
about the project inbox for all incoming requests. Build requests this conversation sent appear
there too, as task titles with **Build · to catalog** below. Each row uses only the request receipt:
state, receiver presence (`live`, `starting` or `offline`) and the reply. An answered discussion
appears only under Notifications. The destination's job details stay private to it.

If catalog is following up on a request originally sent **from** this checkout, include that
request's ID as `priorId` in `project_send`. Pi checks the retained request's source and destination
in reverse, then follows the new request in the original conversation. A peer cannot name a session.
Otherwise Pi compares the request with local session names, recent topics and recent requests to
that peer, prioritizing an exact job reference. Equal matches use stable session order. With only
one live conversation, Pi shows it there. If several are open and none match, or nobody is there,
the job runs in the background. The shared inbox shows a quiet count; nobody has to claim the work.

- Type `/incoming` to open the project inbox. **Alt+I** is an optional shortcut. Select a request to
  see why it appeared, where it runs, its phase, round and recorded checks. Choose **Show in
  sidebar** to keep it listed and open its details there. The sidebar lists up to four followed
  requests. The inbox includes earlier retained requests, even those that finished before you opened
  it.
- Choose **Follow here** for background work, or **Move here** to redirect a subscription. Closing
  or reopening a conversation does not restart a job. A linked conversation that is closed keeps its
  subscription; another destination conversation can still inspect it or move it. If somebody moved
  it while you were choosing, reopen the inbox to see the current row.
- **Decision needed** means a worker asked a question or reported a block needing local guidance. In
  the following conversation, choose **Answer question** and type your answer. Pi resumes the same
  job from its checkpoint with the original scope, isolation and checks. Moving the row or answering
  first invalidates an open answer dialog. A missing dependency, failed check or cancelled job is
  not automatically a question. The peer receives status, not control of the job.
- Open the terminal row for the recorded result, check receipts and local result commit if present.
  Local completion is not proof of a merge or installation. The source receives the settled reply
  through its usual notification. If the original request already returned a failure, Pi preserves
  that receipt and sends a separately identified recovery or replacement outcome to the same source
  conversation. A replacement reports its own checks, never approval of the original candidate.
- The following chat receives a read-only stopped-job notice at an idle boundary. It can inspect the
  record without changing anything. To give local guidance, use **Answer question** or the
  exact-title [checkout job controls](../README.md). Either path checks that the conversation still
  follows the request before applying the decision. No origin shell is required.

## A build that ends without a destination job

A build that ends `failed` from `queued`, `handling` or `admitted` with no linked job returns to the
conversation that sent it. The mailbox records this obligation in the same transaction as the
terminal state. A clarification, a discussion, a linked job (stopped, failed or done) and other
conversations at the source never create one.

- The destination host records its own read: a bounded lookup of its job store for the request, the
  handling turn's model, tool calls and refusals, and whether `job_start` was ever called. It runs
  no worker, check or sandbox probe, so isolation availability stays **not measured** unless a job
  start was refused. The model's explanation is kept separately as untrusted peer text.
- When the sending conversation is idle, Pi starts one triage turn with that record. The turn may
  read, ask the same destination **one** question that is not the unchanged brief, or call
  `project_escalate` with an owner (`user`, `destination` or `source`), the evidenced blocker and
  the next authorized step. Builds, other destinations, local jobs and the shell are refused there.
- A busy sender keeps the obligation. Each wake is counted in the mailbox, so a restart neither
  loses it nor repeats a started turn. A turn that records nothing, or three offers that never start
  a turn, end in one visible host escalation to the user. Nothing is resent.
- An autonomous turn never sends another build to that destination from the same conversation. Only
  a new local user request can. `project_status` shows the host record, the peer text and the
  resolution under `triage`.

## If the handoff stops

The launcher starts a fresh destination Pi session with the installation's default provider and
model, never either interactive transcript. A cold launch does not inherit the sender's API keys,
HOME, Git overrides, PATH, Node options or working directory. Configure the model and its login in
Pi's agent directory rather than relying on an API key exported by the sending shell.

1. For an unknown name, check the known checkouts in the same installation. A disconnected source
   can still list destinations. `stale` means a directory disappeared or changed identity;
   `unavailable` or a discovery error is not an empty list. Never redirect stale mail to a new tree.
2. For a failed launch or `starting` that becomes `interrupted`, verify that the installed wrapper
   is executable and can run from the original destination checkout. A missing process or 30 seconds
   without a heartbeat expires its lease. Open pih there to restore a receiver. Check the provider,
   model, authentication and project instructions there if the destination could not finish a turn.
3. For `job` or `observing` with an offline receiver, reopen pih at the destination. It collects the
   recorded outcome without a second execution. An observer cannot repair a stalled local job. Use
   the returned job ID with the destination's `job_status` to inspect failed checks or blockers.
   Resolve setup there normally.
4. Interrupted deliveries are **not replayed**. Inspect destination jobs before deliberately issuing
   a new request with a new key. If a crash left a link without a committed job, the destination
   reports the missing record rather than starting another worker.

### If a peer build needs a host-only gate (j10)

Read `project_status` at the source or open the terminal row in the destination inbox. A
`host-only-check` means the gate **exists** but did not run. `missing-required-check` means add the
missing gate at the destination; `sandbox-startup` means repair the sandbox launcher, not the code.
The destination retains `receipts.json` under the job UUID's directory and the work-in-progress ref
`refs/pi/jobs/<uuid>/wip`. A WIP is not an applied result. Older failures such as j10 can still say
“Configure the missing required checks”; inspect the destination adapter and original receipts.

For the adapter supplied with j10, `repository-verify` is host-only. It installs locked dependency
sets, uses Node v24.22.3 from a host-home path, installs with Bun, then runs `bin/verify.sh`: repo
lint, Pi verify (format, lint, types and unit tests), both Bun suites and the Python index check.
Other required host gates exercise database routing/recovery, a real handoff provider and a pinned
native board CLI. Changing a runner label does not provision those tools, services or credentials.

- **To verify the peer candidate:** the destination must provision project-owned isolated
  equivalents for **all** required gates, including the services and pinned artifacts they exercise.
  Keep peer code away from host files and provider credentials. Verify the exact retained snapshot
  and collect fresh passing receipts for it. Different bytes, a skipped suite or a manual host run
  are not evidence for j10. No such verifier is declared in this adapter: leave j10 blocked.
- **To get the work done independently:** a local user can open an ordinary destination pih session,
  authorize the desired behavior and specify local write paths. Start a **new** scoped
  implementation job from known destination-owned files, with its normal execution policy and all
  required checks. Do not use a peer WIP, patch, command, script or generated tests as inputs. Do
  not change trust or clear isolation. If the destination also requires isolation, its host-only
  checks remain blocked. Report the new job ID and its own outcome separately; it cannot pass or
  amend j10.

Neither reading status nor receiving a peer brief authorizes the second path. Do not retry the
failed request with a different isolation setting, edit its records or mark it delivered.

Private routing state is in `handoffs-v1/mail.sqlite` under the installed Pi agent directory. Keep
that directory user-owned and private. The limits are 128 projects, 1,024 retained requests, 8,000
characters per brief and 4,000 per reply. Full capacity rejects new records. After collecting a
terminal result, run `pih project-forget REQUEST_UUID` in its source checkout to remove the record
**and its key**. To remove an enrollment, collect and forget its requests at their sources, then run
`pih project-leave ALIAS` there. This removes the explicit alias, not independent installation
evidence for the checkout. Job history stays in the destination job store.
