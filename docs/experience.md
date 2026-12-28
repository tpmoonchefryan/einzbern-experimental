# Review an experience draft

Call `emx-advise experience` from a connected directory. Submit one JSON object on stdin, up to 64 KiB. Use short, approved observations with local event IDs. Omit raw logs, credentials and transcripts. This command runs on an explicit request and does not require telemetry.

```sh
engine="${EINZBERN_HOME:-$HOME/.einzbern}/engine/einzbern.mjs"
node "$engine" emx-advise experience <<'JSON'
{"events":[
  {"type":"topic","id":"t1","text":"Nightly catalog export"},
  {"type":"error","id":"t2","task":"export","text":"The export waited for a prompt."},
  {"type":"success","id":"t3","task":"export","method":"Select batch mode.","text":"The catalog exported without interaction."}
]}
JSON
```

Only the last topic is current. Use one task at a time and start a new topic when the subject changes. Every event needs a unique `id`, a `type` and observation `text`. Repeat deliveries of the same event do not count as new evidence.

- Two consecutive, different `correction` observations describe a user correction.
- An `error` and a later `success` must identify the same `task`. Include the tested `method` on the success as one line.
- A separately verified method uses `verified` with a `task`, `method` and observed result in `text`.
- A `result` or `followup` alone is insufficient. An `inference` following an observation stays separate. Failed attempts and hypotheses stay out of the proposed body and W query.

A complete candidate requests W card advice once through the usual read-only review path. The response has a `status` and `reason`. A `silent` result means the evidence was insufficient, replayed, rejected or already covered. A `deferred` result needs index readiness or independent review of a conflict or ambiguous match. A failed command leaves the review incomplete.

For `draft`, inspect `draft.evidence`, `draft.facts`, `draft.inferences` and the W `advice` separately. Only `draft.body` is proposed text. When `draft.supplements` names a prior card, the body contains the proposed addition. Read that card and verify its scope, revision, source, current library head and any governance references before deciding whether to incorporate the addition. An empty suggestion list cannot establish novelty.

Supply prior `draft.key` values in the optional `rejected` or `seen` arrays on subsequent requests for the same library. The host controls these lists. This command stores neither list and never writes a card. Use the established knowledge workflow for an accepted change. Preserve the actual write receipt, verify the committed ID and body in a fresh read and only then remember the accepted key. Check an uncertain write before any new attempt.
