# Benchmark attribution

The frozen slices retain upstream task identifiers. Source revisions and scorer digests are recorded in `manifests/frozen-20-21-v1.json`. Benchmark software licenses and any terms on the underlying datasets or source documents continue to apply.

| Benchmark | Software attribution | License |
| --- | --- | --- |
| IFEval | Google Research, Instruction Following Evaluation | [Apache-2.0](https://github.com/google-research/google-research/blob/master/LICENSE) |
| BFCL v4 | Berkeley Function Calling Leaderboard, Gorilla project | [Apache-2.0](https://github.com/ShishirPatil/gorilla/tree/main/berkeley-function-call-leaderboard) |
| LongBench v1 | THUDM LongBench contributors | [MIT](https://github.com/THUDM/LongBench/blob/main/LICENSE) |
| BEIR / SciFact | BEIR contributors, SciFact by Allen Institute for AI | [BEIR Apache-2.0](https://github.com/beir-cellar/beir/blob/main/LICENSE) |
| LongMemEval | LongMemEval authors | [MIT](https://github.com/xiaowu0162/LongMemEval/blob/main/LICENSE) |

## Dataset credits and preparation

- Google Research's IFEval prompts and the Gorilla project's Berkeley Function Calling Leaderboard v4 data are distributed under Apache-2.0. The local manifests select 40 records from each and retain their instruction or function identifiers. [IFEval dataset](https://huggingface.co/datasets/google/IFEval) · [BFCL dataset](https://huggingface.co/datasets/gorilla-llm/Berkeley-Function-Calling-Leaderboard)
- HotpotQA is by Zhilin Yang, Peng Qi, Saizheng Zhang, Yoshua Bengio, William W. Cohen, Ruslan Salakhutdinov and Christopher D. Manning. The frozen slice selects three LongBench v1 HotpotQA records with their prepared long contexts, questions, reference answers and IDs. The HotpotQA material and adaptations retain CC BY-SA 4.0. [HotpotQA](https://hotpotqa.github.io/) · [License](https://creativecommons.org/licenses/by-sa/4.0/)
- QASPER is by Pradeep Dasigi and colleagues at Ai2. Three records use LongBench's prepared contexts and references. The dataset card specifies CC BY 4.0. Source research articles retain their respective terms. [QASPER dataset](https://huggingface.co/datasets/allenai/qasper) · [License](https://creativecommons.org/licenses/by/4.0/)
- Yushi Bai and the LongBench authors created MultiFieldQA. Four records come from its Chinese split. The project code is MIT-licensed. The source documents retain their individual terms. The authors describe collection and source licenses in Appendix A. [LongBench dataset](https://huggingface.co/datasets/zai-org/LongBench) · [LongBench paper](https://aclanthology.org/2024.acl-long.172/)
- SciFact is by David Wadden and colleagues. The harness freezes 50 query IDs from the BEIR preparation. Ai2 licenses the claims and evidence annotations under CC BY 4.0 and the S2ORC abstracts under ODC-By 1.0. BEIR labels its packaged dataset CC BY-SA 4.0. [SciFact license](https://github.com/allenai/scifact/blob/master/LICENSE.md) · [BEIR dataset](https://huggingface.co/datasets/BeIR/scifact)

The Chinese unseen tasks and workspaces were authored for this harness. The calibrated wrappers add sensitivity reports and retain the upstream strict metric.
