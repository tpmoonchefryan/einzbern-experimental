# Einzbern Experimental CPU models 1.0.0

This package ranks the visible memory candidates supplied by the engine. Only the engine can decide eligibility, apply the byte limit or commit a write. The package runs offline after installation. Experimental telemetry defaults to off.

| Component | Role | Limits |
|---|---|---|
| frozen.onnx | Multilingual E5 document embeddings | 384 dimensions, 512 input tokens |
| r.onnx and r.npz | LoRA query encoder and ranking and abstention heads | Trained with 448 de-identified retrieval examples. Gains on unseen projects remain uncertain |
| w.onnx and w.npz | Dual-sided DoRA ranking for write review | 354 de-identified examples. Never infer supersession or change a record automatically. The unreliable relation heads were removed |
| t.npz | Shadow timing classifier | Eight event features, with the host feature masked. No proactive reminders. Skipped when telemetry is off |
| tokenizer.json and config.json | Shared tokenizer, thresholds and aggregate statistics | No history, examples, indices or executable code |

The base is [multilingual-e5-small](https://huggingface.co/intfloat/multilingual-e5-small/tree/614241f622f53c4eeff9890bdc4f31cfecc418b3). Training used owner-authorized de-identified project history and aggregate behavior features. [Qwen3-Reranker-8B](https://huggingface.co/Qwen/Qwen3-Reranker-8B) supplied ranking supervision for R. [Qwen4-35B-A3B-FP8](https://huggingface.co/Qwen/Qwen4-35B-A3B-FP8) supplied semantic supervision for W. Both teachers are listed under Apache-2.0. Their weights and outputs are excluded.

The pre-release inspection checks source digests, vocabulary, identifiers, metadata, graph operators, tensor storage and exported numeric arrays. Outputs are embeddings, scores and bounded labels. Statistical inference about training membership remains possible. No differential privacy guarantee is made. Keep local vector indices private. Report privacy concerns privately to the maintainer without posting memory text.

See MODEL-LICENSES.txt for Apache-2.0 terms on owned contributions, MIT notices and modifications. Use the model manifest bound to the signed engine version to verify the download.
