# GOOD-OJ Glossary

Product wording for the exam and AI-review features. This is not a database schema.

| Term | Meaning |
| --- | --- |
| 初始分 / 初始总分 | The judge/contest score before any confirmed AI-review adjustment. Use this wording in UI and docs; do not say 机器分. Persisted fields `machineScore` and `machinePoints` keep their legacy names for compatibility. |
| 调整分 | The process-score change confirmed by a reviewing teacher: final minus initial. It never edits the original judge record. |
| 最终分 / 最终总分 | The score after confirmed adjustments. Unconfirmed items keep their initial score. |
| 评分依据（Rubric） | Per-problem, per-strictness reference criteria: key points, acceptable approaches, coverage ceiling and quality criteria. Generated for teachers, not directly for students. |
| 答卷分析 | Per-submission analysis proposing method coverage ceiling `c`, process-quality suggestion `p`, evidence and code lines. The backend, not the model, computes the score. |
| 实际覆盖率 `a` | Accepted test cases divided by total test cases from judge detail. Missing detail is not zero. |
| 覆盖上限 `c` | How much of the problem's test points the student's chosen method could cover if implemented correctly. |
| 过程质量建议 `p` | Suggested 0–100 implementation quality percentage for the chosen method. It is a reference input to the teacher, not a final score percentage. |
| 折算率 `k` | Teacher-selected maximum conversion rate for the uncovered process gap: 30%, 50% or 70%. |
| 待敲定 / 建议补分 | Analyzed and unconfirmed; 建议补分 additionally has a positive expected adjustment. |
| 已采纳 | Confirmed to use the model's suggested `p`. |
| 保留初始分 | Explicitly kept at the initial score with no adjustment. |
| 成绩发布 / 撤回 | Publishing or withdrawing the reviewed result shown to students. Rejudging requires review/release again. |
