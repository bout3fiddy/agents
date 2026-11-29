# Using a native whiteboard

## Start, reopen or attach

`/start_whiteboard` → **Start or reopen** (also the noninteractive default) opens the session’s
board. `/start_whiteboard native` bypasses the menu. Pair an iPad using the draw URL or the QR on
the Mac stage. Reopen uses `whiteboard-link --native`; pih requires confirmation of the protocol,
owner, binding path and `native: true`. A saved link that cannot identify a native board is not
restored or converted. Use a new session instead. `/stop_whiteboard` detaches only the listener.

**Choose existing** lists shared boards without starting the board daemon. Select by ID even when
names match. Confirm any board this session will leave and any owner it will displace. Cancelling
before attach changes nothing. The drawing, history, queued requests and iPad pairing stay on the
selected board.

If a delivery is in flight, let its owning session finish when possible. **Interrupt deliveries and
attach** shows the affected deliveries for the selected board and any board being left. Exposed
requests (polled but still queued, received, or working) remain in chat as interrupted. They are not
answered or replayed. Unpolled requests stay queued on their own board. Confirm only if you want
those consequences; an unfinished delivery does not mean its owner has stopped. Use a CLI that
supports scoped attachment and native listening (tldraw-sync `01812fe`).

After a lost attach reply, pih can recover with the board’s prepared private binding for that
revision. It never constructs or reads a binding token. A refresh presents the prior file as proof
and writes a fresh output. If proof is unavailable or the assignment or deliveries changed, pih
inspects the same ID again and asks about the current consequences. It tries at most twice. If still
unresolved, choose the same ID again rather than starting a new board. Credentials never enter the
session record.

pih requires version 1 board directions, and links and polls with `--protocol 4`. A mismatch names
the versions of the pih launcher, tldraw-sync CLI and running daemon. A daemon keeps the protocol it
started with. `tldraw-sync stop` saves the board; the next start opens the current daemon. Do not
stop a daemon another session is using without telling its owner. Keep binding files private; never
inspect or paste their contents.

## Read and edit shared shapes

- `scene` returns `session`, `base_sequence`, `records_count` and the absolute private `scene_path`
  artifact (`{session, base_sequence, records, hashes}`).
- `edit` takes one file: `{base_sequence, adds, updates, deletes, request_id?}`. All three arrays
  are required; unused ones are empty. Adds are full records with placeholder ids (`shape:new-…` or
  `binding:new-…`); updates are `{record, base_hash}` with the original id; deletes are
  `{id, base_hash}`. Every operation names a distinct record. pih checks the released bounds first
  (at most 1 MiB + 4 KiB, 1 to 800 operations, 64 lowercase hex `base_hash`, `request_id` matching
  `^[A-Za-z0-9_-]{8,64}$`) and leaves deeper record checks to the CLI.

The reply names `edit_written`, `edit_replayed` or `edit_unchanged`, its matching `result`, the
request ID (by default `file-` and the first 40 hex characters of the file’s SHA-256), a sequence
(null when unchanged) and the minted ids. Each edit is one atomic change and one ordinary iPad undo
step; pih has no revert. A conflict (exit 5) or a named rejection (exit 1) settles the edit. After a
conflict read the scene again and write a new edit. An unknown outcome permits resending only the
identical file until a fresh scene read. pih never rebases or retries an edit itself.

## Requests and answers

One native `whiteboard-listen` process watches each active attachment. The CLI handles reconnects;
there are no periodic poll processes or idle model turns. A stopped listener can be reopened with
`/start_whiteboard`. Binding paths and command templates stay outside the model context. The tool
loads its workflow instructions from the CLI, separately from untrusted event data.

`status` is a one-shot poll showing outstanding requests. Every Send is a `sketch_notify`. An absent
or true `include_sketch` shares the sketch; false is a private chat and requires `text`. An invalid
row rejects the whole poll. The listener never fetches the scene. The host answers a private chat
from text alone. Newer terminal input takes priority over board requests.

A `working` ACK carries no message and is not an answer. `updated` or `failed` finishes the event
with `--message`: the answer the person reads, 1 to 4000 Unicode code points, passed as one exact
argument. pih rejects missing, blank, option-like, oversized or invalid text without trimming or
clipping. An ACK must name an outstanding event delivered on this conversation branch. The host
transcript, tool and CLI output are never streamed.

## Verify on disposable boards only

The host gate `native-board-disposable-cli` runs `tests/whiteboard-native-live.ts` against an
expendable attach-capable CLI with a private HOME, TMPDIR and BOARD_DATA_DIR. It checks native
reopen, in-place edits, replay and conflicts, and races two contenders for the same board. A real Pi
session then picks the exact board. The check changes a delivery after the first confirmation and
requires fresh consent. The same paired client sees the exposed request interrupted, the previously
unpolled request answered, and an answer to its next Send. The check verifies the drawing hash and
loss of both displaced owners’ authority, then stops only its own daemon.

For a manual iPad check, open the same disposable board twice, scan the QR and send a drawing
request. Confirm the edit changes the intended shape and one undo reverses it. Send a private note;
confirm one answer without changing the drawing. Reload the host: delivered requests must not wake
it twice. Detach, reattach and finish any outstanding request. In a new pih session choose the board
by ID, confirm the transfer and send another note without scanning again.

With a disposable board environment and a reviewed CLI, `tests/whiteboard-chat-live.ts` checks a
real private chat. From `harnesses/pi`:

```sh
PI_WHITEBOARD_BIN=/path/to/tldraw-sync node --import tsx tests/whiteboard-chat-live.ts
```

Open the printed iPad URL, turn off sharing the sketch and send a note within ten minutes. Confirm
the scripted answer appears once beside the note. Remove the temporary project afterwards.

Replay a deterministic SDK listener recovery schedule with:

```sh
PI_WHITEBOARD_SEED=24301 npx --no-install tsx --test tests/whiteboard-recovery.test.ts
```
