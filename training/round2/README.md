# Retrieval and timing experiments

Run these research tools from a source checkout. The installed service omits this directory. No step reads a personal library, switches the running model or sends data to a remote judge. Use an isolated output directory with private permissions. The scoring tools use Python 3.11+, NumPy, tokenizers and ONNX Runtime. The student also needs PyTorch, Transformers, PEFT and safetensors. Model identifiers and revisions are in common.py and teacher.py. Use the model cache offline after staging.

## Build and audit

The private input contract contains the nine previously authorized, de-identified historical partitions and their audited SHA-256 values. The original text is never a training packet. `dataset.py OUT --archive ARCHIVE --audit AUDIT_JSON` verifies those inputs and builds a new directory. Omitting both flags produces synthetic fixtures only. Use `python -B test/round2.py` from the repository root for offline tests.

- Each synthetic R, W minutes and W card partition uses a distinct shared pool of 6,144 documents. Matched queries change the target within the same project. Off-topic and incompatible-environment controls retain the entire pool. Every training document is positive once. Only the explicitly judged shortlist contributes to training. The scorer ranks every eligible document.
- The archive import discards mere prior exposure as a positive, strips text down to an ordered vocabulary of common concepts and removes cross-project, future or obsolete candidates. Overlapping historical families, candidate references and text are reserved for the later evaluation partition. Lost positives and ambiguous collisions are excluded. The remaining labels are weak and receive quarter weight. The partition dates of old jobs overlap. Only T has a chronological holdout. Historical results, including W coexistence and supersession, are diagnostic.
- T exports seven event features, an opaque session key and separate proxy labels. The split quarantines sessions crossing time boundaries. Another host is reported separately. Timing, duplicate and cooldown labels do not measure reminder usefulness. No T candidate can act on users.
- `check.py DATA train dev test other_host` checks the files and partition disjointness. `ship.py DATA NEW_DIR` emits train, development and blind input archives. Keep the answer keys and the builder on the scoring machine.

## Run in isolation

In the source directory training/round2, use `python -B SCRIPT --help` to see arguments. Verify checksums before extracting or resuming. Only the training archive belongs on the teacher machine. `teacher.py` binds the pinned model, code, input, passage order and intent. The semantic server has to be started separately on loopback and verified against the specified revision. A and B can run independently if the semantic model is unavailable. Inspect the actual count of usable signals for each teacher.

Use `student.py train` to compare A (supervision), B (ranking), C (semantics) and D (both), with the same seed, batches, base, capacity and optimization settings. Use separate directories for every arm. R and W card adapt queries. W minutes uses a shared adapter on both sides. All default adapters use rank 8 and constrain drift from frozen embeddings and rankings. The optional free, lower-layer and alternate-side strategies are separate ablations. No-match queries are reserved for threshold calibration and diagnostics. Rank loss uses positive queries only.

Each completed checkpoint contains a digest and optimizer state. Only resume trusted checkpoints under identical settings. `--steps` is a smoke run and is excluded from final comparisons. A full first pass uses two epochs. Retain the best development checkpoint according to a rule recorded before training.

## Evaluation boundaries

Run `evaluate.py dev` for the frozen model and each checkpoint. It recalculates all document vectors for dual-sided adapters. Development calibrates the same 10% false-offer limit for every model and mode. Compare pre-gate top-three hits, post-gate hits, coverage, false offers, positive-set recall, recurring top-one passages and retained old targets after swapping the query. Lexical and fusion scores are separate from embedding quality. These are offline rankings. The installed service also applies authority checks, title lookup, successor links and byte limits.

Seal all selected model directories with `evaluate.py freeze` for each matched run before staging the blind inputs. `evaluate.py predict` requires a sealed identity and does not read answer keys. Bring back the predictions before running `evaluate.py score` locally. Compare each arm against the frozen model and compute paired teacher contrasts with the same evaluation cases. Sampling uncertainty uses 5,000 project-cluster resamples. Incomplete comparisons are marked as such.

The synthetic screen in measure.py checks gains, coverage, false offers, substitutions, subgroups and concentration. Passing it only warrants a separate end-to-end replay. New real evidence, governance, privacy, deployment, export parity and reliability remain independent. Do not select on test outcomes or enable a candidate from this workflow. Use `timing.py` separately to evaluate session normalization, training priors, pooled-stream diagnostics and rule controls. Session reset and future-only tests are essential.
