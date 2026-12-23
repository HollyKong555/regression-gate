## Regression Gate

Let the agent check a code change against the repository's bug registry before commit, merge, or release — so a previously fixed bug does not silently come back.

### Usage

1. Keep `.regression-gate/bugs.json` in the repo: one entry per fixed bug with its scope, `forbid` patterns (the old broken shape) and `keep` patterns (the fix that must survive). No registry yet? The plugin ships the latest bug libraries: `default` = walkthrough library WG-001–WG-012 (12 recurring patterns, 32 rules) + 8 demo bugs (20 total), `walkthrough` = the 12 walkthrough bugs, `demo` = the 8 demo bugs. When the registry file is missing, `check` / `list` automatically fall back to the built-in `default` library; run `regression_gate({ action: "init" })` to write it to `.regression-gate/bugs.json` (or `preset: "walkthrough"` for the 12-bug library), then calibrate `glob` / `func` to your repository's real paths and class/method names. The bundled `examples/walkthrough.patch` triggers all 12 patterns and can be used to verify the registry.
2. Ask in chat: "run the regression gate before I commit" or "will this change affect the coupon fix?"
3. The agent calls `regression_gate` and returns one of four verdicts:
   - **blocked**: a guard rule was hit (`forbid` on an added line / `keep` fix removed), and every hit must be handled;
   - **review**: no rule hit, but the change touches a previously buggy file / function (or was reached through the Java impact chain), needing human confirmation;
   - **cleared**: no hit or touch of any registered bug, but a new defect / feature update was detected and is auto-organized into the defect registry (`maint.changed = true`);
   - **cleared**: no hit or touch of any registered bug and no registry update needed.
4. It also returns per-bug hits with file, line and code, the registry auto-maintenance result `maint` (added / updated `UPD-xxx` feature-update entries), unregistered changed files (files covered by new auto-maintenance entries are removed), and a review-ready Markdown report with a "缺陷库自动维护" section.

### Built-in bug libraries (ready out of the box)

- `lib/presets.js` ships with the plugin: `WALKTHROUGH_BUGS` (WG-001–WG-012, 12 bugs / 32 rules distilled from 135 walkthrough issues), `DEMO_BUGS` (8 demo bugs) and `DEFAULT_BUGS` (20), matching the web page's default library and `examples/bugs.walkthrough.json`.
- Selection: `preset: "default" | "walkthrough" | "demo"` (takes precedence over `registry`). Otherwise `registry` is read (default `.regression-gate/bugs.json`); if that default file is missing, `check` / `list` fall back to the built-in `default` library and say so in the report and `registry.preset`.
- `action: "init"` writes a built-in library to `.regression-gate/bugs.json` (default 20 bugs; `preset: "walkthrough"` writes 12; `registry` changes the path). An existing file is never overwritten unless `force: true`. Commit the file to share it with the team and enable auto-maintenance.
- While a built-in library is in use (preset or fallback), auto-maintenance is skipped (`maint.skippedReason = "builtin"`) because there is no registry file to write; `list` also returns the available `presets`.

### Auto-maintenance of the defect registry (when cleared)

- **When it writes**: only when the verdict is cleared (no blocked / review items) and functional changes are extracted from the diff. Blocked / review runs never modify the registry.
- **What it writes**: per feature module, new or updated `kind: "update"` feature-update records (`UPD-001` onward, no guard rules) with covered files (`glob`), changed functions plus added / removed line samples, update time, updater, product version and the last 8 history entries.
- **How it writes**: a sibling temp file is atomically renamed over `.regression-gate/bugs.json`; the registry's own git diff is ignored so it never counts as changed code.
- **Deduplication**: re-checking the same diff does not add duplicates and yields "cleared: no registry update needed". Pass `maintain: false` to disable writing, and `updatedBy` / `version` to record the updater and product version.
- Later changes touching files covered by an auto-maintained record enter "review" so a human confirms they do not break that feature.

### Impact analysis and regression scope (Java)

`check` also runs a call-chain impact analysis by default (inspired by JCCI): changed lines → enclosing Java method → walk callers upward → Controller API endpoints.

- Returns `impact`: changed methods, affected methods, affected APIs with full propagation chains (e.g. `PriceUtil.calcDiscount → CouponService.applyCoupon → OrderService.createOrder → OrderController.createOrder → POST /api/order/create`).
- When a registered bug's function lies on an impact chain without being touched directly, its entry is raised from "safe" to "review" (`impactRaised`) with the chain and related APIs attached.
- The Markdown report gains an "影响面与回归范围" (impact & regression scope) section that can be used as a regression checklist.
- Only `.java` files are parsed (test and build directories skipped); non-Java repos are skipped with a note; pass `impact: false` to opt out.

### Rule health check

`regression_gate({ action: "validate" })` checks the registry format and then audits every `keep` rule against the current repository (read-only): a `keep-missing` issue means the fix snippet can no longer be found inside the bug's glob scope (renamed/refactored away, feature removed, or a wrong glob); `glob-empty` means the glob matched no files at all. `.git`, `node_modules`, build output, binaries, lockfiles and the registry file itself are skipped. `forbid` rules are not audited.

### Notes

- Static rule matching plus heuristic call-chain analysis only: no code is executed, every verdict is a clue for a human reviewer and does not replace tests. Impact analysis is not a full type solver: reflection, dynamic proxies, MQ, AOP and XML-wired call chains are not traced.
- When the verdict is cleared and `maintain` is not disabled, the plugin rewrites the repository's `.regression-gate/bugs.json` to organize new feature-update records; pass `maintain: false` to keep it read-only.
- A registry exported from the Regression Gate web page can be saved directly as `.regression-gate/bugs.json`; the built-in default library matches the web page's 20 built-in entries.
- The built-in walkthrough globs assume a common Spring Boot + Vue layout; calibrate them for your repository. Built-in libraries are static data.
