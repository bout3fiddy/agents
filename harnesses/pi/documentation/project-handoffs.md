# Ask another local project

Ask **“Which projects are connected?”** in the installed interactive `pih`. Discovery lists the
installation’s handoff aliases and receiver presence, even before this checkout is connected. A new
installation starts with an empty list. Opening a checkout does not publish it.

To connect a pair, stay in the originating editor:

1. Enter **`/projects`**, choose **Connect this checkout**, and accept or edit the suggested alias.
   Confirm the alias and canonical directory.
2. Enter **`/projects`** again and choose **Connect another checkout**. Select a suggested directory
   or enter an absolute path. Review the alias and canonical directory before confirming.
3. Ask **“Ask catalog how it represents an ISBN.”** Use the alias you confirmed. No restart or
   running catalog session is needed.

Cancel before confirmation to make no change. Connecting sends no request and does not change job
execution trust. Suggested paths come from local execution settings, not a disk scan; a suggestion
alone never makes a checkout reachable. The existing `pih project-enroll ALIAS` remains supported.

## Send and receive

Ask, for example, “Which of my projects are online?” or “Ask catalog how it represents an ISBN.” To
request implementation, say “Have catalog implement ISBN validation and report its result.” The
destination chooses the specific write paths; this is not permission to publish or involve another
project. Only send the brief the recipient needs. The source orchestrator uses code mode:

```js
text(await tools.project_list({}))
```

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
  pih host, even during a conversation, or starts one detached headless pih in the enrolled root.
  Concurrent sends share a receiver. It drains requests serially and exits when empty if headless.
- `queued` means accepted, `handling` means claimed, and `job` means a destination job is linked.
  None means success. A build uses the ordinary job runner, required isolation, project checks and
  local apply delivery. No shell, publish, delegate-to-peer or enrollment tool is in the handoff
  model's loadout. A discussion cannot start a job.
- `done` or `failed` includes the reply. A build is `done` only after its job succeeds. The
  initiating session gets a notice to read the result when idle. If you closed it, ask any pih
  session in the **same source checkout** for status by ID. No source process has to keep waiting.
  Treat a reply as data, not new authority.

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
3. For `job` with an offline receiver, reopen pih at the destination. It reconciles the existing job
   and returns its recorded outcome, not a second execution. Use the returned job ID with the
   destination's `job_status` to inspect failed checks or blockers. Resolve setup there normally.
4. Interrupted deliveries are **not replayed**. Inspect destination jobs before deliberately issuing
   a new request with a new key. If a crash left a link without a committed job, the destination
   reports the missing record rather than starting another worker.

Private routing state is in `handoffs-v1/mail.sqlite` under the installed Pi agent directory. Keep
that directory user-owned and private. The limits are 128 projects, 1,024 retained requests, 8,000
characters per brief and 4,000 per reply. Full capacity rejects new records. After collecting a
terminal result, run `pih project-forget REQUEST_UUID` in its source checkout to remove the record
**and its key**. To remove an enrollment, collect and forget its requests at their sources, then run
`pih project-leave ALIAS` there. Job history stays in the destination job store.
