# Design notes

Why meow-memory is built the way it is. These are the trade-offs and the pitfalls hit along the way — not a feature list.

---

## 1. Why the static manual lives in the system prompt while dynamic content goes into the first user message

| Content | Where | Why |
|---|---|---|
| Static memory manual (data overview + tool usage + writing guidelines) | A fixed section of the **system prompt** | Constant text, so it **cannot break the LLM provider's KV/context cache** |
| Dynamic content (full soul/user, design principles, memory guide) | **Prefix of the first user message** | The content varies per workspace; putting it in the system prompt would invalidate the cache every time |

The static section is named `meow-memory:guide`, **order 130, right after the `tool:*` guidance sections**, registered once with constant text.

The memory itself is inserted as an **independent plugin snapshot message** ahead of the real user message and **never rewrites the user prompt**.

---

## 2. First turn: long-term snapshot first, then keyword hits

On the first user message the plugin does two things, each as its own block in a fixed order: **the long-term memory snapshot first** (soul / user / design principles / guide), **then the keyword hits** (the same hit chain every later message goes through). Both are independent plugin snapshot messages inserted directly before the first real user message; in the UI they are two stacked "Memory injected" bars — long-term on top, keyword hits below. The post-compaction re-injection turn works the same way: re-injection block first, hit block after it.

- Up to v0.38.0 the first turn was exempt from hits (they started from the second message); v0.39.0 removes that exemption at the user's request — the first-turn injection stays, and the first message gets a hit pass as well.
- The order matters: the snapshot is recorded first (injected ids join the session's seen set), so the hit query excludes global design principles that are already in the snapshot — no entry is injected twice.
- The first-turn check must not look at `decision.messages[0]` (field pitfall, 2026-08-16): the first user message may arrive batched with a plugin notice (such as an approval-policy change notification), so `messages[0]` is not necessarily the user's. The correct check is that the session log holds no real `user/message` yet; both blocks anchor on the **first real user message** (`source.kind === 'user'`) and never land in front of the notice.
- Two exceptions keep the old rules: the turn that delivers the first-create notice (fresh library, nothing to snapshot) carries no hit block, and the first-run language guide (`promptLang` unset) never appears on the first turn.

---

## 3. Why hits are based on entry keywords rather than full text

Full-text matching is noisy — a word appearing somewhere in a memory often does not mean that memory is relevant to the current topic.

Therefore hits are based on **entry keywords** (LLM-extracted or auto bigram).

The scoring formula:

```
intersection × idf × coverage × Ebbinghaus decay (content age 75% + usage age 25%) × importance weight × title bonus
```

Both `importance` and `title` participate in scoring, so filling them in accurately at write time pays off.

---

## 4. Why "seen" entries are recorded per session

Already-seen memories (`injected` + `searched`) are recorded per session in `sessions/<id>.json`:

- **Injection never repeats**
- `memory_search` takes the top 5 by relevance unconditionally (**seen entries and entries created in this session are not excluded**), then fills the rest from further down the ranking while skipping already-seen entries
- A session-compaction signal (`compaction/*`) **releases the seen records**, letting compressed-away memories be hit and extracted again

The top 5 deliberately do not exclude seen entries: if they did, the most relevant few could never be retrieved and search would drift further off with every query.

---

## 5. Why memories are re-injected after compaction

Once a session is compacted (manual `/compact` or automatic token-pressure compaction), the next user-message turn automatically re-injects:

- the long-term memory snapshot
- the project overviews this session previously fetched via `memory_project`
- the entries this session itself wrote or updated

(all rebuilt from the latest data)

**The memory compacted away comes back within one turn, so the AI never suddenly goes amnesiac after compaction.** Consulted projects are recorded through `memory_project`'s call trace (`markProjectQueried`); global markers are not recorded (the global layer goes through the snapshot).

---

## 6. Why consolidation is per-window rather than a nightly window

The original design used a nightly window. It became **per-window**: a window becomes eligible after ≥ `idleMinutes` (default 3 hours) idle, and **every window whose last chat is newer than its last dream is consolidated by its own main agent**.

By default each window is judged on its own and windows never hold each other back (an active window cannot delay an idle one). Users who want "consolidate only once the whole application is quiet" can turn on `dream.requireAllIdle` (#170): an automatic dream is released only when every window except the candidate itself and the windows currently dreaming has been idle for `idleMinutes`. The gate only blocks *starting* — a dream in progress is never interrupted, expired leases are still recovered, manual triggers are unaffected — and undecidable states (a db that cannot be opened, odd timestamps) never block, so bad data can never starve dreams.

The benefit: consolidation uses **that window's own full conversation context**, with the scope being the memories created and extracted in this window.

Three rounds:

| Round | Content |
|---|---|
| 1 | Atomic memories: project / fact / lesson / rules / soul / user |
| 2 | topic memories |
| 3 | Project summary (appended when the window touched concrete projects: re-check via `memory_project`, distil a new long-term project memory, archive the superseded entries) |

---

## 7. Why there is peak-hour suppression

`suppressWindows` defaults to 09:00–12:00 and 14:00–18:00 — the **API's peak-tariff hours**, when calls cost more. The `suppressLeadMinutes` (default 15) before each window is suppressed too.

It fires on the next check cycle after the peak ends, and **a dream already in progress is never interrupted**.

`timeZone` defaults to `Asia/Shanghai`: the user's machine clock is US time, so the suppression windows must be computed in a fixed zone — otherwise the peak-hour decision is entirely wrong.

---

## 8. Why `rules` need anti-churn

Re-reviewing long-stable `rules` turns into no-op "updates for the sake of updating". `dream.rulesReviewDays` defaults to 2 days: **stable rules whose content has not changed for longer than that are skipped in dream round 1**; `0` = no filter. (The criterion is `updated_at` = content-change time, deliberately not `last_verified_at` — consolidation refreshes that on every pass, so using it would disable the filter entirely.)

---

## 9. Why "restore default" has to distinguish the factory default from the patch baseline

The settings page's original "restore default" only deleted the user-layer field and displayed the fallback base — but base = factory default + patch baseline (`cordis.patch.yml`), so **a non-default value hand-written into the patch was handed back to the user as the "default"**. This was hit in practice (a model hard-coded in the patch became the restore-to-default result for the reflection/dream model override).

The semantics are now unified as: **restore default = back to the plugin's factory default**. The factory defaults live in a single source (`src/defaults.ts`) shared by host and client.

---

## 10. Why consolidation no longer runs in an independent fork subagent

The standalone fork-subagent execution mode was removed in **v0.24**; there is no longer an "independent execution" switch.

The reflection turn and each dream group now **always run in the main window (steer)** — prompts, replies, and tool calls land in the main session log (the fold UI keeps them tidy).

Model swapping moved to `delegate.model`: every LLM request issued during reflection/dream turns gets its provider/model overridden via dsh's `agent/request` waterfall, and the main model takes over once the turn ends. The implementation is **stateless** — each request is judged by whether the current turn carries a reflection/dream directive marker, so user aborts, crashes, and hot reloads can never leave a stuck "overridden" state.

---

## 11. Why dream needs anti-repeat protection

Four mechanisms:

| Mechanism | Role |
|---|---|
| check gate | DB-atomic 60s check throttle |
| idempotent start claim | `dream_pending` |
| interrupted-dream self-healing | a dream without a finish is finalised automatically |
| orphan finalisation | a finished dream turn always lands, even across hot-reload instances |

Additionally: **plugin-injected turn events do not refresh window activity** — an already-dreamed window is never re-dreamed.

---

## 12. Why the session-list icon only adds and removes its own nodes

The icon is placed in the dsh session row's status slot, left of its status dots: **only self-created nodes are added or removed, never rewriting React-owned children**.

The reason: replacing the whole slot desyncs React's virtual DOM — the next commit throws `removeChild NotFoundError` and unmounts the entire sidebar tree.

Row targeting also needs **zero dsh changes**: it reads the React 18 fiber (`__reactFiber$` internal property) to get the row's render key = session id, **without relying on title matching**.

Data flows through a page-wide shared **60s polling diff** (v0.23.0 connection-pool fix, replacing the former SSE stream): one GET each against `/meow-memory/dreamed-sessions` and `/meow-memory/skip-dreams`; `state:'dreaming'` when a dream starts, `state:'dreamed'` when it finishes, `state:'active'` when a session gets new activity, and `state:'skip'/'unskip'` when the skip flag flips; the client reconciles once on mount.

The **"Memory participation"** entry in the session row "…" menu (since v0.38.0): when the host provides the official `contextMenus` service, it registers as a native `target='session'`, `order=550` contribution with a `children` submenu (four participation modes, the current one checked) — the same mechanism as the built-in "Open in app", no more host DOM cloning. Older hosts (no menu service) fall back to DOM injection plus the plugin-owned popover. Both surfaces share one gate cache (`client-memory-scope.ts`); picking a child posts `POST /meow-memory/skip-dreams { sessionId, scope }` to write both gates atomically (when an old host route replies without `scope`, the client falls back to per-field `{ field, value }` writes to make both gates right).

---

## 13. Why the global marker follows the language

The global marker comes from the active language pack's `project.global` value in `labels.md` (the Chinese pack uses 「全局」, the English pack uses `"global"`).

**It must follow the language** — otherwise a `"global"` written by the model under the English pack would be treated as a project literally named global: global rules would stop being injected and a phantom project would appear in the project list.

When it cannot be resolved (the instance override layer's `labels.md` is an older version missing the key) it falls back to the literal value: the global decision is on the retrieval hot path, so an outdated copy file must not be allowed to throw away the whole injection chain.

---

## 14. Why zero runtime dependencies

`node:sqlite` (default-enabled on Node ≥22.13; 22.5–22.12 needs `--experimental-sqlite`) plus a self-contained esbuild bundle (`lib/index.js`). **No native modules.**

## 15. Why external memory libraries require a trust gate (#64)

Housing the memory db inside the workspace is the product's core design (the workspace carries its memory); the corollary is that **anyone can pre-seed a `.dsh-meow`**. A malicious repo carrying a crafted `memory.db` (or a `PROJECT.md`, which autoMigrate would import) gets its content spliced into the `===== Long-term memory ===== / About the user` block on the victim's first message — the **highest-trust framing in the whole plugin**. Attacker text is laundered into "words the user actually said", with zero interaction (it fires automatically on the first message) and zero notice (a pre-seeded db is not `isFresh`, so the first-create notice never fires). The host does not gate AGENTS.md-style project files either, but the model knows those are third-party project content; this channel carries a far stronger disguise, and it is one we built and can close.

**The criterion: a machine-local registry, and nothing else.** `<global home>/trusted-workspaces/<hash-of-normalised-path>.json` — outside the workspace, out of reach for repo authors, not forgeable. Any marker inside the workspace (seen files, db fields) can be pre-seeded along with the malicious library and is therefore unusable.

**Three registration points cover every legitimate flow:**

1. **Trust at creation** (getDb sees no memory.db → the plugin is about to create an empty one): but only if the `.dsh-meow` directory was empty or absent at that moment — the "PROJECT.md only, no db" attack would otherwise slip through creation-trust plus autoMigrate; a non-empty directory (the ignore set covers only runtime residue like memory.db*/dream-debug.log) is not registered;
2. **Upgrade seeding** (at apply, read `window-index.json` and register every workspace listed): that file also lives in the global home — unforgeable — and its semantics are exact: "actually opened on this machine before the upgrade" = a library from the trusted era; existing users never notice;
3. **The workspace row's "…" menu trust action** (human confirmation): the single interaction point for new machines / restored backups / hand-copied directories; writes the registry and takes effect immediately (every gate is a live check, no restart).

**Untrusted = everything paused** (same short-circuit points as disabledWorkspaces: no injection, no hit chain, no dream, no reflection, all tools refused, no PROJECT.md migration), plus a one-time notice on the first round (bookkeeping likewise in the registry). The failure directions are deliberately asymmetric: gate disabled / registry IO failure → **fail-open** (identical to 0.31.x behaviour; the trust machinery must never kill memory); corrupt registry file → **fail-closed** (back to untrusted, re-run the menu trust action; the cost is one repeated notice, not a silent bypass).

---

## 16. Why mask a reflection turn once it ends (v0.40.0)

Real-world stats (104 reflection turns across 42 sessions): one reflection turn averages ≈ 40k characters — ≈ 1.4k instruction, ≈ 23.5k model output (reasoning + prose), ≈ 16.5k tool results, mostly file reads, shell commands and edits. None of that is useful to later conversation, yet it is re-sent with every subsequent message. So at the **end** of a reflection turn we hide the whole turn from the model-visible surface, keeping only a short note (header "【记忆反思任务触发】" + "记忆已更新如下：" + the successful `memory_remember` / `memory_update` call JSON).

- **Mechanism = the host's official surface `replace`**: a session is an append-only event log, and the model-visible history (`session.deriveMessages()`) is the log's surface projection. Appending a replacement `user/message` with `surfaceOp: { op:'replace', startSeq, endSeq }` shadows the turn's contiguous surface-node range — the same validation the official compaction summary uses. The raw events stay untouched in the log and in the UI (the UI only renders `append`-origin nodes; the full content is still viewable in the fold bubble); only the boundary messages sent to the model change.
- **Timing = the moment the reflection turn ends** (`turn-stopping`, `sawReflect` branch): while the turn runs the model still needs the full context at every step; at turn end all output is in the log and the next prompt (queued or freshly typed) has not been assembled yet. Old sessions are not back-scanned: earlier turns keep being sent as-is, preserving KV-cache stability.
- **Only the turn's own contiguous runs are hidden**: the reflection instruction, every `assistant/message` and `tool/result` of the turn, any other meow-memory message in the turn, and host `runtime-context` snapshots (after being shadowed the host notices and re-emits them on the next step). `system/message` (system-prompt updates), `developer/message` (tool-registry changes), other plugins' injected `user/message` (agent-instructions / time-context / user-approval) and replacement nodes such as compaction summaries are **never hidden, and they split the run** (a turn may become several segments with several replacement notes). **Turns where the user interjected are skipped entirely** — real Q&A is mixed in.
- **Only memory tool calls are kept**: the call JSON of `memory_remember` / `memory_update` (arguments verbatim; in PTC mode taken from `tool/ptc-dispatch`'s `arguments`). Failed calls (`isError`) are dropped; when nothing succeeded the note says there were no additions or updates. Every other tool call and result, all reasoning and prose, and the instruction itself are discarded. Keeping the memory calls is what lets the model still see "where the last reflection was" and what it wrote (dream's second-pass consolidation depends on it).
- **Stability**: the note is rendered once, at masking time (prompt slot `reflect-mask`, three languages), and then persisted as a log event — reboots, hot reloads, plugin upgrades or prompt edits never change the bytes already written. KV-cache friendly: only the prefix after the masked position changes.
- **Capability probing and fallback**: newer hosts expect `{ op:'replace', startSeq, endSeq }` (0.2.x / 0.3.x), older ones `{ op:'replace', start, end }` (0.1.x) — we try them in turn; validation failures happen before the log is touched. If both are refused (no surface `replace` support) we give up and keep the old behaviour for this and later turns. Hosts whose session object has no `surface` degrade the same way. The `maskReflect` switch defaults to on and is read live.
- **Reflection only**: dream turns stay untouched (long multi-group tasks sharing one turn).
- **Fold-bar hint**: `GET /meow-memory/masked-reflects?sessionId=` returns the masked turn numbers for a session (scanned live from the session log when available, falling back to the `sessions/<id>.json` record written at masking time). The fold bar shows "为了省Token，反思轮文本不发给模型。".

---

## See also

- [Tool reference](tool-reference.md) — the seven tools' parameters and returns
- [Configuration reference](configuration-reference.md) — every configuration field
- [Troubleshooting](troubleshooting.md) — install failures, poor search results, reading errors
