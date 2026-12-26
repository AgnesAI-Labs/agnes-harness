# Computer Use design audit and proposed revisions

English | [简体中文](computer-use-design-audit.zh-CN.md)

This historical review compares the [AGH design](computer-use-design.md) with the [DSH Computer Use source at 9e7a095561](https://github.com/deepseek-ai/deepseek-harness/tree/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/computer-use). It involved static analysis only. The Chinese review retains the original working copy's line numbers and links to corresponding sections in the current document. Later revisions may have addressed individual findings.

The design approximated the 25 raw DSH methods with additional safeguards. The evidence was insufficient to claim equivalent desktop performance across the default DSH experience.

## P0 — Define the comparison before accepting results

### P0-1 — Scope the baseline to raw mode

Sections 1, 4.2 and 16.5.1 should identify the 25 raw methods as the baseline for 59D. Standard, Creator, Minimal and agents without a preset defaulted to DSH's persistent `cua_run_code` mode. Its per-agent Node/TypeScript environment supports retained variables, loops, branches, batching, screenshot processing, `inspect` and object composition. Providing the `createCuaApi` library alone leaves those model-facing behaviors outside the comparison. Qualify every parity claim accordingly.

### P0-2 — Track capability differences

Before section 16.5.1, add a register with an ID, DSH behavior and source, AGH behavior, classification, impact, acceptance task and release decision. Classify each item as implemented, an intentional difference or a gap. Attach the register to G06. An unapproved gap precludes a claim of full coverage.

| ID | Capability to track |
| --- | --- |
| DSH-01 | Persistent program mode |
| DSH-02 | Windows system scrolling via SendInput |
| DSH-03 | Dynamic parameterless AX actions |
| DSH-04 | AX tree depth and node limits |
| DSH-05 | Request size and screenshot delivery budgets |
| DSH-06 | Repeated key-down events |
| DSH-07 | Model instructions and platform guidance |
| DSH-08 | Extra privacy, field and effect restrictions |

### P0-3 — Make the acceptance criteria measurable

Section 16 counted scenarios demonstrated by C and promised by B. This omits demonstrated capabilities that B excludes. Freeze the denominator at 05A using demonstrated DSH capabilities in scope. Record exclusions as uncovered. The 99/98/95/90 percent thresholds and permitted performance margins cannot establish universal equivalence.

Report protocol and capability coverage, task success non-inferiority and safety incidents separately. Require zero safety incidents. Limit G06 conclusions to the tested scope when gaps lack waivers. Without a comparable DSH Windows build, publish absolute Windows results only. Decide before 05A which optional items affect the baseline.

## P1 — Decide how to handle differences

1. **Windows scrolling (§§4.2 and 11, 55A).** DSH's ResolveScroll moves the pointer and sends wheel events through SendInput. The reviewed AGH schema lacked this scroll variant. Either document the difference centrally or cover permission, foreground hit testing, inputGap, cancellation, release and C10 acceptance.
2. **Dynamic AX actions (§10.2, 45G).** DSH handed unknown parameterless actions outside attribute writes to AXUIElementPerformAction. AGH required a trusted catalog entry, an executor and known risk. Record lost app-specific operations or specify coverage for common dynamic actions.
3. **AX traversal (§10.1).** DSH on macOS defaulted to 5,000 nodes and depth 50, with maxima of 100,000 and 512. The reviewed AGH design started at 200 and 8, ordinarily expanded to depth 12 and capped at 10,000 and 100. Measure extra reads, latency and task success for the same window. Check response size before raising limits.
4. **Text and screenshot budgets (§§10.1 and 12).** Compare AGH's 4,096 UTF-8 bytes with DSH's 1 MiB request budget for typeText, setValue and paste pending 46B. The AGH compatibility profile allowed 8–1,456 pixels per side, 128 KiB PNG and 256 KiB per envelope. DSH allowed 32 MiB responses before model routing. Assess final readability and task success for dense text, tables, canvas and tall Retina captures in 41A and 59D.
5. **Repeated keys (§10.3).** DSH repeatIfHeld repeated ordinary key-down events. AGH refused duplicates pending 42A. Multiple pressKey calls have different semantics. Include 42A or record the gap.
6. **Model guidance (§8).** DSH's 149-line skill covered initial reading, Level 4 preference, user activity, recovery, system input and handoff. Compare early stopping, incorrect actions and success with the same model in 59A and 59D. Port relevant guidance or document deliberate simplification.
7. **Safety boundaries (§§10 and 12).** Privacy masking, sensitive-field refusals, effect approvals and binding text to purpose can narrow the executable scope beyond application consent. Record intentional restrictions explicitly in 59D and G06.

## P2 — Clarifications and revision order

Distinguish platform limits from AGH protocol limits. Reconcile app-scoped Mac keyboard operations in sections 4.2 and 10.3 and include them in task 42. The 59C matrix of 25 plus seven methods excludes persistent execution, skill guidance and held-input inspection and release. Track those separately. A correct safety refusal cannot offset an unsupported capability.

First define scope, the register and acceptance criteria. Then decide on scrolling, dynamic AX actions, traversal, media budgets and repeated keys. Record omitted optional work including 42A, 45G, 46B and 55A. Carry the decisions into 05A, evidence for 59C and 59D, and G06 sign-off.
