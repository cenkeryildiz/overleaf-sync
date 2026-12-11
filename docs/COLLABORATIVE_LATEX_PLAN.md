# LaTeX Local — Collaborative LaTeX Plan

Revision 11 December 2026, evening (Europe/Madrid). Rewritten from the version that grew by appended dated sections: one statement per fact, the newest verified entry wins, superseded checkpoints removed. Binding rules, designs, acceptance tables and decisions are kept. The previous text is commit `b1586a8` of this file; the pre-rewrite history of 10 December is `e46a524`; the long plan from before 25 November is on branch `work/compact-extension-20261125` @ `eff9f7f`. Use them only for old evidence.

Notation: **verified** = a check was run and its result recorded here; **unverified** = claimed in an earlier entry or inferred, not re-checked; **built** = implemented, no acceptance check passed.

## 1. Purpose, scope and exclusions

**Product.** A Chrome extension for macOS: an offline LaTeX editor with local autocompile and exact source↔PDF navigation; collaboration on the local network (LAN) and over the internet without an application server; optional private GitHub storage for persistent projects; saving to an ordinary folder on the Mac; optional local Python/R/Jupyter tools; and AI agents in VS Code that read the open project and suggest edits the user approves. It reuses the native CE+ editor, OT, file tree and PDF viewer. One native helper program (`latex-local-host`) provides TeX, LAN relay, agent bridge, research sandbox and GitHub access.

**Why it is useful.** A person can write, compile and share LaTeX with nothing installed except the extension (and optionally the helper): no server to run or pay for, projects stay on participants' computers (or a private GitHub repository the owner enabled), and an agent's edits are only ever suggestions.

**In scope.** Chrome on macOS; stages 1–6 below; the Finder/VS Code launcher that opens `.tex` files in LaTeX Local and saves them back to the original folder.

**Excluded.** Windows (plan: `Kod/Projects/WINDOWS_PROJECTS_PLAN.md`, shared with Data File Viewer), other browsers, a VS Code extension of our own, an application server, paid relays (the TURN/443 rung is dropped), CRDTs, a second transport or engine, Connected mode (the CE+ server), release/publication until the user decides (REL-01).

**Where things are.**
- Repository: public `https://github.com/cenkeryildiz/overleaf-sync`. All current work is on branch `work/agents-20261201`; `main` (`718b1c4`) is older and changes only with a release decision.
- Owner's Mac: working checkout `~/overleaf-agent` on that branch (tip `b1586a8` at this revision; one uncommitted test edit, section 12). `Kod/Projects/Collaborative-LaTeX-Plan.md` points to `Kod/Projects/Rust/overleaf-sync/docs/COLLABORATIVE_LATEX_PLAN.md`, an older checkout (`work/simultaneous-recovery-20261115`, not used for code) whose plan file is kept equal to this one.
- Installed app: `~/Downloads/LaTeX_Local_Phase6_20261124`; its `SOURCE.txt` names `f624530` (verified 11 Dec). None of the work since then is installed there (it lacks `github-open.mjs`/`github-sync.mjs`, and its helpers are the old four; the next install migrates them). The current package for testing is `~/Downloads/LaTeX_Local_20261211_v3` (built from `380b25b`, one installer `Install LaTeX Local.command`; not installed). Older notes named build `d20627b` for the installed app; that is unverified and contradicted by `SOURCE.txt`.
- Other worktrees from earlier stages remain in the home folder (`~/overleaf-lan-*`, `~/overleaf-s3*`, `~/overleaf-s5*`, `~/overleaf-p4-a`, `~/overleaf-ext-fix`, `~/overleaf-su-rejoin`); check each for unpushed work before removing. The DESKTOP-01 worktree and branch are gone (merged).

## 2. Current state by stage (11 December 2026, evening)

| Stage | What the user can do | State |
|---|---|---|
| 1 — Offline editor | Create/import/edit, autocompile to a real PDF, word/math-level source↔PDF navigation, files, preferences, export, recovery, in-app TeX package install. | Complete for Chrome/macOS. Offline browser suites re-run 11 Dec pass (section 4). |
| 2 — LAN collaboration and shared compilation | Share on this network with link + passcode + names; owner permissions; View right; opted-in participants compile for others; optional Python/R/Jupyter. | Built. Loopback suites pass (section 4). Two physical Macs: partial run on 28 Nov only; simultaneous edits/carets, shared compilation and every change since are not run on two Macs. |
| 3 — Internet rooms | `#room=` link + passcode, verified snapshot, live editing, any online peer coordinates, owner-signed membership, each peer compiles locally. | Built; one-Mac real-service runs and loopback suites pass; two-network matrix and hostile-peer canary run open. |
| 4 — Release and size | Lower memory use; per-library Cache/Offline; smaller package; later, download from GitHub Releases. | SIZE-02 (b) memory release done. SIZE-02 (a) Cache/Offline and SIZE-03 deduplicated tiers built and merged; packages and compiler-bundles suites pass on them; the install-size/RSS comparison pass is not recorded. REL-01 postponed until the two-Mac tests pass. |
| 5 — VS Code AI agents | Claude Code, Codex or Copilot read and compile the open project and suggest edits; the history records typed vs AI text. | Built; `agents` suite 24/24 on 11 Dec; one live Claude Code run (8 Dec); full real-agent acceptance (AG-06) open. |
| 6 — Persistent GitHub projects | Private repository per project, automatic saves, discovery on a new computer, co-owners, conflict preservation, history and restore, removal/transfer, Settings by topic. | Built (GH-01…GH-09). GH-10 real-account run 15/15 (10 Dec); co-owner, transfer, conflict apply, restore and the GitHub UI in Chrome open. |
| Desktop (DESKTOP-01, unweighted) | Open an original `.tex` from Finder/VS Code in Chrome and save back to its folder; new projects choose "This Mac" folder or private GitHub first. | Code merged (11 Dec). Real-browser original-file check passes on a synthetic folder. The macOS launcher/default installer has never been run; waits for the user (section 6). |

## 3. Completion ledger (recounted 11 December 2026)

**Rules:** weight = estimated total effort, relative points. Credit bands: 0% planned/absent; 25% reusable checked component, workflow not integrated; 50% complete workflow implemented, checks not passed; 75% integrated with partial checks and named gaps; 100% every assigned check passes. Earned = weight × credit; stage % = earned / weight; the total sums points. Credit changes only after an implementation or check result; a failed check lowers it. Weight history: 548 points (W7) → 635 (W8, 25 Nov: SU-01…SU-12, SIZE-02, REL-01) → 686 (W9, 1 Dec: Stage 5) → 786 (W10, 8 Dec: Stage 6 replaces S6-04). Unweighted work: the `latex-core` Rust migration, the one-helper merge (section 10.2), SIZE-03 (inside SIZE-02) and DESKTOP-01.

**Credits were not changed on 11 December.** The 11 December runs were loopback/offline suites and did not complete any piece's assigned physical or real-service check, so the "built, untested" rows keep 50%; where a suite exercising the piece passed, the gap column says so only if the suite's own scope is recorded. Totals recomputed from the rows below.

| Stage | Weight | Earned | % |
|---|---:|---:|---:|
| 1 — Offline editor | 154 | 154 | 100% |
| 2 — LAN and shared compilation | 279 | 245 | 87.8% |
| 3 — Internet rooms | 168 | 106.25 | 63.2% |
| 4 — Release and size | 16 | 9 | 56.3% |
| 5 — VS Code AI agents | 51 | 48.1 | 94.3% |
| 6 — Persistent GitHub projects | 118 | 83.5 | 70.8% |
| **Total** | **786** | **645.85** | **82.2%** |

Implementation alone (counting work whose only gap is testing as done): about 99.5%; not built is REL-01 (after the two-Mac tests) and the temporary agent-chat branch (section 6).

**Stage 1 (154/154):** S1-01…S1-10, S5-01…S5-05, S5-07, S6-01…S6-03 at 100% for packaged Chrome/macOS. Physical accessibility, other OS/browsers and native-TeX package installation (S5-06, Stage 2) not covered.

**Stage 2 (245/279):** S3-06…S3-16 (research runtime, math checks, cells, outputs, analysis, dependencies) 150/150.

| Piece | Deliverable | Weight | Credit | Remaining gap |
|---|---|---:|---:|---|
| S2-01 | Encrypted LAN helper transport | 14 | 75% | Two physical Macs. |
| S2-02 | Share button, link/passcode, session names | 7 | 75% | Two physical Macs. |
| S2-03 | Text/undo/carets and exact project transfer | 12 | 75% | Simultaneous edits/carets on two Macs. |
| S2-04 | Owner grants, restricted storage, independent copies | 10 | 75% | Forged tickets only unit-tested; physical run. |
| S2-05 | Loss/rejoin/stop/reconcile/revocation | 6 | 75% | Stop with a connected guest; forged/revoked rejoin matrix. |
| S2-06 | Helper package/install and two-device release | 3 | 50% | Single installer `Install LaTeX Local.command` built 11 Dec, not run from a package; two Macs. |
| S2-07 | Share panel and Join screen | 3 | 75% | Two Macs. |
| S3-01…S3-05 | Native TeX selection, contribution opt-in, fair scheduler, job transfer, loss/cancel/retry | 60 | 75% | Real two-device shared compilation (blocked on 28 Nov: guest had no native helper). |
| S5-06 | Packages for a selected native TeX | 10 | 75% | PKG-T04 from a helping participant's page, then reopen. |
| SU-03 | Simpler LAN setup | 4 | 50% | Built 10 Dec (installer for all Chrome-family browsers, firewall only after typed consent, uninstaller, "Show QR code", campus note); install/uninstall on a clean profile not run. |

**Stage 3 (106.25/168):**

| Piece | Deliverable | Weight | Credit | Remaining gap |
|---|---|---:|---:|---|
| S4-01 | Room link, discovery, NAT traversal, ciphertext relay | 14 | 75% | NAT/blocked UDP/outages on real networks. |
| S4-02 | Peer transport with bounded backpressure | 10 | 75% | Loss/NAT/relay paths on real networks. |
| S4-03 | Join by verified snapshot | 8 | 75% | Two-network run. |
| S4-04 | Coordinator election and loss-free handover | 16 | 75% | Crash around acknowledgement on a real network. |
| S4-05 | Owner-signed membership, transfer, backup, revocation | 14 | 75% | UI built 10 Dec (SU-06). |
| S4-06 | Fork detection and explicit reconciliation | 12 | 50% | Two-group fork run; an internet-room fork is detected but has no user path (section 6, pending). |
| S4-07 | Nobody online: reopen local copy, sync next meeting | 4 | 75% | "Offline" share pill built 10 Dec. |
| S4-08 | Per-peer local compilation | 3 | 75% | Missing-package/absent-TeX cases in rooms. |
| S4-09 | Security checks | 10 | 25% | ONLINE-SEC-01 canary run. |
| S4-10 | Licences, package, two-network checks, release | 10 | 25% | Licences/package rules done 10 Dec; two-network checks and release open. |
| SU-01 | Layered connection fallback | 10 | 75% | The TURN/443 rung is dropped (no paid relay); direct, free relay and broker rungs need physical networks. |
| SU-02 | Connection diagnosis messages | 4 | 100% | — |
| SU-04 | Faster handover | 5 | 75% | Standby successor built 10 Dec; real-network p95 ≤ 5 s unmeasured (loopback 2.6 s). |
| SU-05 | Rejoin gaps and away list | 10 | 50% | Away list approved and merged 10 Dec; gap tests on the merged build. |
| SU-06 | Ownership and permission UI | 6 | 50% | People list and View right built 10 Dec (room protocol 3). |
| SU-07 | Hostile-peer hardening | 4 | 75% | Physical canary run. |
| SU-08 | Chunked, resumable snapshot | 8 | 100% | — |
| SU-09 | Comments, tracked changes, chat, presence | 5 | 75% | Latency on real networks. |
| SU-10 | Compilation visibility | 4 | 75% | Two-device fairness. |
| SU-11 | Copy merge-back and offline status | 5 | 50% | Built 10 Dec with a stable LAN project id. |
| SU-12 | Real network matrix | 6 | 0% | Not run. |

**Stage 4 (9/16):** REL-01 4 points, 0% (postponed). SIZE-02 12 points, 75%: part (b) memory release done and measured (idle footprint about 2.2 → 1.07 GiB; first compile after release +1.3–1.7 s); part (a) per-library Cache/Offline and SIZE-03 built 11 Dec, merged, `packages` (19) and `compiler-bundles` suites pass on the new build; the measured size/RSS comparison against the previous package is open (section 10.6).

**Stage 5 (48.1/51):** AG-01…AG-05 (38) 100%. AG-06 (4) 50%: installer sets up Claude, Codex and VS Code; one live Claude Code run 8 Dec; full acceptance open. AG-07 (9) 90%: "Save a copy" in a shared session and disk growth untested.

**Stage 6 (83.5/118):**

| Piece | Weight | Credit | State |
|---|---:|---:|---|
| GH-01 account and provisioning | 12 | 100% | Device-flow sign-in and Keychain in real use; real provisioning passed. |
| GH-02 snapshots | 16 | 100% | Real save/unchanged/pull with digest passed. |
| GH-03 automatic saving | 12 | 75% | Unit tests pass; timer, handover and final-leave not run for real. |
| GH-04 discovery and binding | 8 | 75% | Real discover and link by id passed; dashboard UI not run. |
| GH-05 co-owners | 14 | 75% | Unit tests; real invite/remove needs the second account. |
| GH-06 conflicts | 16 | 75% | Real competing save preserved as a conflict branch; resolution apply not run. |
| GH-07 history and restore | 10 | 50% | Built 10 Dec; the History panel's empty-list defect and the touched-files-changed guards fixed 11 Dec; real restore not run. |
| GH-08 removal and transfer | 10 | 50% | Built 10 Dec; real repository deletion through the helper passed; dialog and unfinished-deletion Retry fixed 11 Dec, not run for real. |
| GH-09 Settings redesign | 12 | 50% | Built 10 Dec; browser suites were updated to its tabs and pass (section 4); no design-acceptance run. |
| GH-10 cross-feature qualification | 8 | 25% | 15/15 two-computer core run; rest open. |

## 4. Verified test status (as of the evening of 11 December 2026)

All runs on the owner's Mac with synthetic projects and disposable profiles; source at or after `b1586a8` unless stated. This replaces every earlier same-day list.

**Repository checks.** `npm test` 476 pass / 1 skip / 0 fail with line coverage (unit tests reach ~45% of runtime JavaScript lines; Rust not measured). Later commits touched tests, `native-workspace.mjs` (opened-PDF guard), the installer and this plan; the affected browser suites below were re-run.

**Offline browser suites (Chromium 1194; test-only folder picker `test/browser/browser-folder.mjs`).** All pass on the current source staged over the built package: project-library, compiler-bundles, share-panel, native-host-errors, p2p-identity, size-memory, history-zip, agents (24), research (22), packages (19), pdf-word-navigation, offline-store, lan-compile (9), p2p-room, lan-native (27), native-packages, p2p-native, chrome-extension (with `EXTENSION_COMPILE_AVAILABLE=1`, the packaged mode; includes the opened-PDF reload), chrome-extension-compile, research-absent, cells (23), research-shared, lan-compile-faults, lan-compile-share (TeX helpers long-lived; process count constant from compile 1 to 10), agents-shared (incl. the foreign-extension check, `380b25b`). Real macOS folder picker `local-disk.browser.mjs`: pass on the v3 package source (Chrome edit on disk in 323 ms; outside edit protected; new project asks for its folder).

**Server suites on staging `127.0.0.1:8081` (`latex-google-local-app-1`, synthetic accounts; never the 8080 demo).** Pass: participant, pass-equivalence, long-session (full 40 compiles; RSS 1114 → 923 MiB, ~135 ms/compile), live-cursors, caret-typing, offline-ui, session-checkpoint, hosting-authorization, phase-coverage, recovery-restart, import-preview-copy, synctex-align, continuous-preview (`previous` profile). Not passing on staging, not product bugs: `recovery` (its "New project" step targets the demo server's UI), synctex-questions and hybrid-preview (staging TeX lacks `exam.cls`), continuous-preview `leading` profile (needs a `CANDIDATE_BUNDLE`). Size/memory at defaults (offline package): pass; 120-page PDF in 2.3 s; RSS peak 1355 MiB, returns to ~270 MiB when idle.

**Rust.** core 112/112; native helper 108/108 (two TeX tests need TeX on PATH); coordinator has no tests; compile-sandbox 1/1 and incremental-preview 3/3 in a disposable `rust:1.90-slim-bookworm` Linux container (offline, host crate cache).

**Python.** math check 38, research analysis 23, research kernel 20: pass (conda `myproject`).

**Integration.** lan-loopback 9/9, lan-helper 3/3, participant-coordinator 22. Not run: native-concurrency, compile-worker-restart, compile-container-boundary, oidc-native-smoke (use the demo/clsi containers); hosting-backup (creates containers/volumes; skipped by decision); native-tex, incremental-tex (start their own containers); participant-sdk and participant-catalog (need the pristine upstream busytex assets, a download). `scripts/check-package.mjs` verifies a planning `dist`, not the extension package.

**Real services.** GH-10 two-computer GitHub run 15/15 on 11 Dec with the v2 helper (repository created and deleted, deletion confirmed). One-Mac internet room with real MQTT/STUN: join 2,902 ms, handover 3,473 ms.

**Not run at all:** two physical Macs (section 9.1), the two-network matrix, ONLINE-SEC-01 canary, real AG-06 runs, GH-10 co-owner remainder (needs the second account), the desktop `.tex` default installer (waits until the user loads the new package), physical accessibility.

## 5. Open items

**Next implementation and test actions (in order).**
1. Optional: make `recovery` follow the staging UI ("Create a new project"), and add `exam.cls` to staging or change the synctex-questions/hybrid-preview fixtures.
2. Desktop `.tex` default setup (`runtime/chrome-extension/desktop/install.mjs`; `--restore` undoes it) only after the user has loaded the v3 package in Chrome.
3. Two-Mac LAN run (section 9.1), then the internet matrix and canary (9.4), then AG-06 (10.7), then the GH-10 remainder (needs the second GitHub account).
4. REL-01 after the two-Mac tests pass (needs the user's answers, section 10.6).
5. Temporary agent chat for the two-Mac tests: decided, not built (section 6).

**Known limits and defects.**
- **LAN:** whether macOS blocks the helper too (9.3); Arc's native-messaging path is unverified (the installer registers it); automatic rejoin timed out on 28 Nov; copies saved before SU-11 carry no base and get no merge card; copies saved before the stable LAN project id match only their own session. LAN sharing offers every private interface address (so a Thunderbolt Bridge cable works when the network blocks devices; `22ee070`), verified on loopback only.
- **View right (protocol 3):** an older peer is refused at join ("Update LaTeX Local on both computers"); the viewer's read-only editor is a DOM guard (edits through e.g. Replace are refused by the checks, with a status message; upload/rename/delete buttons stay visible and end in the note); viewers can trigger a shared compile and their caret is shown; new joiners still start with Edit; a viewer can never coordinate.
- **Internet:** no TURN/443 rung, so networks that block direct and free-relay paths cannot join; SU-04 real-network p95 unmeasured; the share pill reads "Offline" also for an owner alone right after sharing and during a short reconnect; an internet-room fork is detected but has no user path.
- **GitHub:** whether the app's user token may manage collaborators/invitations (Administration permission) is unverified; discovery reads at most 200 repositories with one marker request each and blocks the helper meanwhile; a GitHub deletion resolves the name from the id immediately before deleting (no delete-by-id exists); resolving a conflict is refused in a live shared session; bringing in a newer version does not import its PDF/history; the history list includes resolved conflict commits; the checkpoint count is fixed at 20; a history read checks the project marker and manifest digests, not that the commit is on the default branch; agents see co-owners' commit messages through `list_checkpoints`; "Download a ZIP copy first" omits the review log and may omit history; "this computer only" does not warn about unsaved GitHub changes; UTF-8 BOM is dropped on import/pull.
- **Copy merge-back:** text above a 4 MiB base budget or not valid UTF-8 is compared by digest and kept as both versions; beyond about 2,000 lines per side the changed middle becomes one hunk (more conflicts, never a wrong merge).
- **Settings (GH-09):** relies on the shipped CE+ dialog's tab/pane ids; Advanced holds only the read-only settings-format row.
- **Desktop folder saving:** no compare-and-swap in the File System Access API, so an unavoidable window remains between the pre-close hash check and the close; a file edited on both sides blocks later unrelated structural syncs until the project is reopened. Chrome's folder grant and "edit files" prompt always need one explicit click.
- **Packaging:** inline `sourceMappingURL` in bundles not enforced; zip.js version unrecorded; the image-derived test-file rule removed nothing on the current build — read the printed count on the next build.
- **Memory:** a 21.6 MiB LAN transfer peaks at 58–70 MiB (test metric; LAN-R02 closed).
- **Authorship** is recorded honestly by this software, not proven (section 10.7).
- **Staging data:** leftover synthetic-account projects remain on staging (section 6).

## 6. Decisions

**Decided 11 December 2026 by Claude on the user's delegation:**
- An opened PDF stays on the automatic compile at open (done, `642af48`).
- The helper is started on open for GitHub only after this browser has used GitHub or the project has a GitHub record (done, `6b34819`).
- The foreign-extension security test accepts "forbidden" or (no reply AND no helper process for the other origin): done and passing (`380b25b`).
- The `hosting-backup` integration drill (creates containers and volumes) is skipped for now; the owner-backup path is unaffected.
- The desktop `.tex` default setup waits until the user loads the rebuilt package in Chrome.
- Leftover synthetic-account projects on staging are left in place.
- One installer, `Install LaTeX Local.command` (done, `1412be0`).

**Decided by the user (binding, newest first):**
- **11 Dec:** SIZE-02 (a) — each TeX library a compile needs is downloaded on demand; a prompt at each download offers "Cache" (kept, evicted when space is needed or the cache is cleared) or "Download for offline" (kept until removed), with "Remember my choice"; Settings › Compiling & packages lists every library with its size, Cache/Offline choice, Remove, "Download offline" for ones not yet fetched, totals, "Clear cache" and the default for new libraries. SIZE-03 options A, B, C1, D (C2 not chosen). Test downloads are allowed; delete every unneeded package afterwards. No paid relay of any kind: the TURN/443 rung of SU-01 is dropped (strict networks get the diagnosis message). Install the 9–10 Dec-and-later build with rollback, then delete old builds and caches once it is verified. REL-01 after the two-Mac tests pass. Second GitHub account: the user creates it later; co-owner and transfer runs wait. Temporary agent chat for the two-Mac tests: the agent on each Mac may read and send room chat; build it on its own branch, never merge it, and delete the branch and every build containing it after the tests. (The existing branch `work/private-chat-20261209` is a different feature, one-to-one encrypted chat; its status was not assessed here.)
- **11 Dec (user request):** new projects default to the dark app and editor theme; existing projects keep their saved theme.
- **11 Dec (DESKTOP-01 scope):** open original `.tex` files from Finder/VS Code in Chrome through LaTeX Local, with Chrome edits written to the original file after an explicit folder grant; new projects choose their destination first (a folder on this Mac, or a private GitHub repository with no local `.tex` copy); never label a pending GitHub save as published; reuse the existing GitHub UI/backend; scoped to the macOS launcher and the existing LaTeX Workshop recipe in VS Code (old recipes and PDF settings kept).
- **10 Dec, second round:** add a "View" right (sees document and PDF live; cannot type or upload; every computer refuses their edits; all participants need the new version). The LAN owner announces a stable project id so a saved copy merges back into later LAN sessions of the same project. The Share-on-this-network step asks the owner's name once (remembered), shown to guests in the people list and the removed notice.
- **10 Dec, designs:** SU-03 — QR behind a "Show QR code" button; under it "Campus or dorm Wi-Fi often blocks devices" with "Use an internet link instead". Removed guest — a full-page notice replacing the editor (who removed them; what they keep; "Back to my projects"). S4-07 — nobody online is shown only in the share pill ("Offline · syncs when someone joins", hover explains). SU-11 — on rejoin a card lists the copy's offline changes per file with Compare; "Merge into the room" sends ordinary edits, "Keep separate" leaves the copy; nothing overwrites others. GH-09 — Settings tabs by topic: Editor, Compiling & packages, Sharing, GitHub, AI agents, This computer, Advanced; a search box; a scope tag on each setting (this project / this computer / everyone in the session). SU-06 — a People list in the Internet room panel like the LAN list: rights dropdown (View / Edit / Edit + keep a copy), Owner badge, ⋯ menu with Make backup owner, Transfer ownership…, Remove. SU-05 away list approved as built.
- **10 Dec:** implementation first, tests afterwards ("I want to have the things finished without tests"). Real GitHub testing allowed ("you can test github").
- **9 Dec:** merge the four native helpers into one (left to Claude by the user; done 10 Dec).
- **9 Dec, GitHub UI:** GH-05 — "People with access" is one row in Settings › GitHub (owner, co-owners, open invitations with Remove; incomplete removal with Retry; username field with "Invite as co-owner"; live-session guests need no GitHub access; co-owners see the list read-only; invitations to this account show with Accept). GH-06 — conflict resolution is one row in Settings › GitHub ("Review conflict" lists what resolving changes without applying; "Apply and save"; "Not now"). GH-07 — History gets a "Saved on GitHub" view next to "This computer" (recent checkpoints, default 20; Compare; Restore… this file or the whole version; restoring always adds a new version after a confirmation that nothing is deleted; "Show older"); an agent's restore proposal is an ordinary suggestion. GH-08 — one "Remove…" dialog with four choices (this computer only; stop saving to GitHub, keep here; delete on GitHub, keep here — owner; delete on GitHub and here — owner), "Download a ZIP copy first" on by default, typing the name to confirm a GitHub deletion, the note that others' copies are not deleted; "Transfer ownership to [co-owner]" in Settings › GitHub, incomplete with Retry until accepted. (Built as a "Remove…" button on each project row: the Projects page has no project menu.)
- **9 Dec, GH-05:** personal repositories; the owner's account holds each project; co-owners are GitHub write collaborators; only the owner deletes or transfers; viewers stay session-only. Real accounts approved for GH-10: `cenkeryildiz` plus a second account (username still needed); disposable private `latex-local-test-*` repositories deleted afterwards.
- **9 Dec:** the commit that put the second computer's account name into public history stays (no rewrite or force-push); that name must never appear again in anything pushed.
- **9 Dec, Rust:** all nine RC parts move to `latex-core` unconditionally; no before/after measurement campaign; correctness tests of moved code must pass on the Rust path.
- **8 Dec:** Stage 6 (GH-01…GH-10) replaces S6-04; REL-01 stays separate.
- **1 Dec:** REL-01 postponed. Stage 5 decisions Q2–Q5 (section 10.7).
- **27 Nov:** offline work continues autonomously; only LAN/internet physical testing stays pending.
- **25 Nov:** `[DFV]` items feed Data File Viewer (section 10.10); stages merged; SU-01…SU-12, SIZE-02, REL-01 added.
- **20 Nov:** internet-room behaviour (section 10.4). **19 Nov:** ONLINE-SEC-01 (section 10.4); keep tests and fixtures. **15 Nov:** Windows deferred.

**Pending (waiting for the user):**
- Load the rebuilt package in Chrome (the step that unblocks installation and the desktop `.tex` default).
- The second GitHub account's username (co-owner, transfer runs).
- Whether agents may see co-owners' commit messages through `list_checkpoints`.
- A user path for an internet-room fork (S4-06).
- Whether "Download a ZIP copy first" must include the review log and history, and whether "this computer only" must warn about unsaved GitHub changes.
- Whether UTF-8 BOM must be preserved on import/pull.
- REL-01: which branch becomes `main`, the version/tag, the ZIP contents (section 10.6).

## 7. Working on this project from another computer

For a Claude or Codex agent on a computer other than the owner's Mac.

**Get the code.** `git clone https://github.com/cenkeryildiz/overleaf-sync && cd overleaf-sync && git checkout work/agents-20261201`. The repository is **public**.

**Tools.** Node ≥ 22 (`npm ci`). Rust stable with `rustup target add wasm32-unknown-unknown` (`npm test` first builds `core.wasm` through `scripts/build-core.mjs`). Browser suites need Playwright with Chromium and, for some, a TeX Live `bin` folder. Use one `CARGO_TARGET_DIR` per checkout: a target shared by several worktrees mixes `latex-core` copies and fails with "multiple versions of serde_json" (on the owner's Mac the agreed shared target for the single checkout is `/Users/macc/overleaf-agent/runtime/core/target`).

**Checks.** `npm ci && npm run typecheck && npm test && npm run validate`, `cargo test --manifest-path runtime/core/Cargo.toml` and `cargo test --manifest-path runtime/chrome-extension/native/Cargo.toml`. Last recorded results: section 4. For repository/release changes also `npm run build` (needs a commit containing the intended inputs) and `npm run test:package`.

**Browser suites** (`test/browser/*.browser.mjs`; each header lists its variables) need a built extension in `LATEX_EXTENSION_BASE` / `LATEX_EXTENSION_PATH`. `package.mjs <destination> [image]` builds one from a Docker image that exists only on the owner's Mac; elsewhere build it from `runtime/participant-compile/hosting/Dockerfile` (slow) or use a copy of the installed app folder with the current runtime files overlaid. Run suites one at a time; parallel runs time out. Suites that create projects import `test/browser/browser-folder.mjs` (stand-in folder picker; headless pickers cancel). `local-disk.browser.mjs` uses the real picker: `PLAYWRIGHT_MODULE`, `PLAYWRIGHT_EXECUTABLE`, `LATEX_EXTENSION_PATH`. Never use `screencapture` (macOS screen-recording prompt).

**The helper:** `LATEX_LOCAL_HELPER=<latex-local-host>` (the old `LATEX_LAN_HELPER`, `LATEX_AGENT_HELPER`, `LATEX_TEX_HELPER` and `LATEX_RESEARCH_HELPER` remain aliases; `test/helper-env.mjs`).

**Rules.** Follow `AGENTS.md` and section 8. Never commit or print secrets; before every push scan the diff and new history for key patterns (`sk-`, `ghp_`, `github_pat_`, `AIza`, `AKIA`, private-key headers, JWTs, `user:pass@`). No `Co-Authored-By` or "Generated with" lines. Stop and ask before any release, install into the user's Chrome, change to `main` or repository visibility.

**Claiming and pushing back.** Claim an item by adding a line under Claims (item, computer, date/time with timezone), commit and push to `work/agents-20261201` before starting; if the push is rejected, pull and look again. Work on `work/<item>-<yyyymmdd>`; when checks pass, merge into `work/agents-20261201` (`--no-ff`; module lists in `package.json`/`package.mjs` usually need both sides), rerun `npm test`, scan, push. Never force-push. Then update section 12 and mark the claim done.

**Claims:** none active. DESKTOP-01 (Codex then Claude, owner Mac, claimed 2026-12-11T19:41:30+01:00) is done as code: merged into `work/agents-20261201` at `b6de27c`; branch and worktree removed. Its machine setup (launcher/default registration) is a user-gated step, not a claim.

## 8. Binding rules

- **Build first, check after:** implement the whole item, run its checks once, fix what they found, then update this plan. No baselines or feasibility campaigns between steps. Timebox interface reading to 30 minutes per item.
- **Data safety:** synthetic projects and disposable browser profiles only. Never write the user's projects, real profiles or installed package without a verified copy and rollback. Restricted participants' source never enters durable storage, caches or logs.
- **Test servers:** never use the 8080 `sharelatex` demo server for tests or synthetic accounts. The staging server is `127.0.0.1:8081`, container `latex-google-local-app-1`. Several suite defaults still name 8080/`sharelatex`; always set the variables of section 9.7.
- **Reuse:** native CE+ editor/OT, `lan-room.mjs` framing/AES-GCM/replay checks, `p2p-*.mjs`, `lan-sync.mjs`, `lan-transfer.mjs`, the `latex-core` crate, the one native helper and the existing browser harnesses. No CRDT, no second transport or engine, no new dependency without a recorded comparison.
- **Agents (Stage 5):** a participant's own AI agent may read a project and suggest edits only under section 10.7. No remote member, peer or server-supplied content can reach that channel.
- **Stop and ask:** first contact with a new external service (TURN or another relay also needs a confirmed hard spending cap, and is currently dropped); a new listener; real accounts or credentials beyond those the user approved (section 6); UI design of new buttons, menus or panels; a timebox exceeded twice; loss-free handover not achievable with the reused OT.
- **Not allowed:** running or paying for an application server; storing project content anywhere but participants' computers, except a project's private GitHub repository the user enabled; sending passcode, keys or source in clear to signaling/relay services; sending compile jobs between internet peers; downloading executables at runtime; silent package installation; pushing `main` without the release decision (it triggers publication); editing Chrome's Secure Preferences to load the extension.
- **Secrets and publication:** before any push, package or release follow the user's global secret checklist on the diff, new history and built output. Never put keys in URLs, logs, localStorage or bundles. Keep GitHub secret scanning and push protection on; workflow `permissions:` least-privilege; actions pinned by SHA.
- **Tests:** keep test scripts, fixtures and reference results; remove only disposable profiles, packages and scratch after a run.
- **Evidence:** loopback, one-Mac/two-profile and physical/two-network results are recorded separately; one-Mac runs prove logic, not network behaviour.

## 9. Test procedures

### 9.1 Two-Mac LAN acceptance (S2-01…S2-07, S3-01…S3-05, S5-06; CEX-LAN-FINAL-01 + LAN-COMPILE-01)
- **Prerequisite:** two physical Macs on a network that allows device-to-device traffic; both run `Install LaTeX Local.command` (helper + opens Chrome Extensions with the folder path copied); uninstall with `Uninstall Sharing Helper.command`).
- **Run once on both Macs:** share/join with link + passcode + name; concurrent Unicode edits, undo, carets; byte-exact binary/PDF transfer; wrong passcode, revoked and forged joins refused; host loss → lock → rejoin; restricted participant leaves no project after reload; permitted participant saves a copy, edits offline and merges back (SU-11); downgrade; stop sharing with a connected guest (removed-guest page). Then shared compilation: host without TeX, one contributor and one non-contributor; only opted-in workers claim jobs; opt-out/loss/cancel/retry never duplicate or publish stale results; a second contributor joins fairly; PKG-T04 install from a helping participant's page and reopen.
- **Record:** join time, request → visible PDF, queue wait, bytes, memory.
- **Pass:** all of the above on physical devices. **On failure:** keep Stage 1 usable, disable sharing or contribution, preserve owner projects and repair.

### 9.2 Physical results so far (28 November 2026, two Macs over a phone hotspot)

Guest-AI report supplied by the user and reviewed the same day; reported observations, not an independent replay. Guest: macOS 26.6.2, Chrome 158.0.8127.37; owner: macOS 15.8.3, Chrome 158.0.8127.89; app source `a4cda19`.

| Scenario | Result | Limits |
|---|---|---|
| Join / wrong passcode | PASS | Join time not measured; refusal does not distinguish wrong code from unavailable room. |
| Unicode edits / own Undo | PASS for separate bidirectional edits | Not an overlapping-edit or full-document-equality check. |
| Simultaneous editing / carets | NOT RUN | — |
| Nested/binary fixtures / visible PDF | PASS (three fixtures by SHA-256; marker visible in both PDFs) | Not shared compilation or PDF latency. |
| Restricted copying / grant / offline copy / downgrade | PASS within the app's project store | Browser caches not inspected. |
| Disconnect / lock / manual rejoin | PASS for manual rejoin after 37 s | Automatic rejoin timed out. |
| Revocation (one guest) | PASS | Forged/revoked rejoin matrix open. |
| Stop sharing | PASS (listener closed) | Guest was already revoked. |
| Shared compilation | NOT RUN | Guest had no native TeX helper. |

Chrome on the guest could not reach the owner directly; the session ran through a temporary loopback relay on the guest (`127.0.0.1` → owner). See 9.3.

### 9.3 LAN-DIRECT-01 — guest Chrome refused by macOS

- **Symptom (28 Nov):** from the guest, Terminal reached the owner (ping, TCP, WebSocket upgrade 101) while Chrome failed with `ERR_ADDRESS_UNREACHABLE`, even before the passcode; Chrome's Local Network switch was on and toggling it did not help.
- **Cause (analysis, not reproduced):** `ERR_ADDRESS_UNREACHABLE` is the kernel's `EHOSTUNREACH`; macOS Local Network privacy most likely refused the Chrome process (a known, still-open macOS 15/26 problem with stale or duplicate Chrome entries). Loopback is exempt, which is why the relay worked.
- **Finding (10 Dec):** a guest with the helper installed already joins through it, not through Chrome's socket (`lan-ui.mjs` `helperAvailable()`/`helperSocket()`); the 28 Nov guest most likely had no helper.
- **Built (10 Dec, `8a99895`):** the helper names the cause on `EHOSTUNREACH`/`EPERM` (allow `latex-local-host` under Local Network, or the network isolates devices); without the helper the join page names the macOS setting, duplicate rows and installing the helper.
- **Open:** whether macOS also blocks the helper process (it should have its own Local Network entry). Check on the next two-Mac run: guest with helper joins; without helper the message appears; `curl` to the owner works while Chrome fails; Chrome Beta (a different app to macOS) connects.

### 9.4 Internet rooms: acceptance scenarios (P2P-T01…T08) and network matrix

Milestones: P2P-ROOM-01 (T01, T02), P2P-OWNER-01 (T03, T04), P2P-HANDOVER-01 (T05, T06), P2P-FINAL-01 (T07, T08). Targets (unmeasured on real networks): a 5 MB snapshot joins within 10 s; direct edit-to-peer p95 ≤ 300 ms; handover pause ≤ 5 s. Last real-service run: join 2,902 ms, handover 3,473 ms (earlier runs 9–16 s).

| Test ID / assigned milestone | User action and required evidence | Failure action |
|---|---|---|
| P2P-T01 / P2P-ROOM-01 | Share, join from another network, receive exact Unicode/source/binary snapshot, edit concurrently, undo locally and see named carets; compile a real local PDF with exact revision/SyncTeX identity. Wrong passcode, unknown member and tampered/missing/oversized snapshot fail without project writes. Capture traffic to verify encryption and absence of credentials/source in signaling payloads. | Refuse join, retain originals and last valid PDF; keep LAN mode available. |
| P2P-T02 / P2P-ROOM-01 | Exercise direct connection, NAT traversal, approved ciphertext relay fallback, blocked UDP, discovery outage and relay outage. Show which path is active and explain unreachable rooms. Verify bounded queued bytes/backpressure under a slow peer, packet loss and reordered/duplicate messages. No silent public listener, payment or cleartext fallback. | Show unavailable/reconnecting and retain authorized pending work; never claim universal NAT reachability. |
| P2P-T03 / P2P-OWNER-01 | Creator transfers ownership with recipient acceptance; reject forged/stale membership, old-owner signatures, coordinator self-promotion and two competing transfers. Owner reload preserves usable protected identity; lost-key/backup claims follow one documented acceptance rule. Partition alone cannot prove owner-key loss or justify a takeover. | Freeze permission changes under the last verified authority; no automatic promotion. |
| P2P-T04 / P2P-OWNER-01 | Remove a peer while online and while partitioned; rotate keys and reject its reconnect, old invitations and replayed frames. Apply signed permission downgrades before further operations. Scan restricted-session storage/cache/export/recovery/compiled outputs for synthetic source markers. State that already downloaded copies cannot be recalled. | Deny affected access/persistence; retain owner data and independently authorized copies. |
| P2P-T05 / P2P-HANDOVER-01 | Three peers type during graceful departure, coordinator crash and crash immediately before/after acknowledgement. Verify exact expected text/history, stable operation IDs, one active epoch, no lost/duplicate acknowledged operation and recoverable unacknowledged edits. A stale coordinator must not overwrite the new history. | Pause ambiguous shared editing; preserve candidates and permitted exports for review. |
| P2P-T06 / P2P-HANDOVER-01 | Partition into two editing groups, make text and create/rename/delete/binary changes, reunite, detect divergent histories and explicitly reconcile. Close all peers, reopen an authorized local copy offline, edit and later rejoin. Restricted users remain locked and cannot persist a copy. | Retain both authorized versions; never silently overwrite or infer permission from possession. |
| P2P-T07 / P2P-FINAL-01 | Run ONLINE-SEC-01 against malicious peer/coordinator/signaling/relay, including forged helper messages, canary-file reads, resource exhaustion and remotely triggered research/package installation. Neither a join nor a received project may execute code, install resources or send a compile job to another peer. | Block internet acceptance on any boundary failure; preserve passing offline/LAN scope. |
| P2P-T08 / P2P-FINAL-01 | Packaged extension on two physical computers on different networks; repeat join/edit/leave/rejoin/handover and local compile. Record exact runtime versions, snapshot size, join time, edit latency p95, handover pause, relay bytes, peak memory and short repeated-use trend against the targets above. Run existing offline/LAN regressions once. | Record unsupported paths and missed budgets; repair correctness failures before acceptance. |

Network matrix SU-12 and ONLINE-SEC-01: sections 10.5 and 10.4. Run on two physical Macs on different networks; one-Mac runs do not count.

### 9.5 Real-GitHub runs

`test/real/github-two-computers.mjs` (its header explains; it creates and deletes one disposable private `latex-local-test-*` repository). Last run (10 Dec 2026): release `latex-local-host` from `d093192`, account `cenkeryildiz` (existing Keychain credential), two simulated computers with separate settings journals: **15/15 PASS** — status; provision (private, bound); first save commits; identical save makes no commit; second save commits; pull returns the text with matching digest; history lists the saves; computer B discovers (marker compatible) and links by numeric id; B pulls the same version; A saves; B's competing save is refused, nothing overwritten, kept as `latex-local-conflict/…`; the conflict is listed; main keeps A's text; the owner deletes the repository through the app. Verified independently: `gh api` 404, no test repository left, Keychain item intact. Not covered: co-owner invite/remove, ownership transfer, conflict resolution apply, GH-07 restore, the GitHub UI in Chrome (the first two need the second account). The GitHub suites that run offline use the fake host `test/fixtures/github-fake-host.mjs` (now with history and removal operations).

### 9.6 Agent acceptance (AG-06)

Section 10.7, step AG-06: real Claude Code and Codex runs from VS Code on a synthetic project. Copilot only if the user installs it.

### 9.7 Server-backed suites on staging

Staging is `127.0.0.1:8081`, container `latex-google-local-app-1`; the demo `sharelatex` server on 8080 must not be used. Set, per run: `HOSTING_TEST_BASE=http://127.0.0.1:8081` and `OVERLEAF_TEST_BASE=http://127.0.0.1:8081`, `HOSTING_APP_CONTAINER=latex-google-local-app-1` (synthetic accounts are created inside that container by `test/browser/synthetic-accounts.mjs` and passed only through process memory and child environments; the recovery suites also read `OVERLEAF_TEST_ALICE_EMAIL/PASSWORD` and `OVERLEAF_TEST_BOB_EMAIL/PASSWORD`; never print or store the passwords), `PLAYWRIGHT_MODULE`, `CHROME_PATH`. Other variables: `EXTENSION_COMPILE_AVAILABLE=1` (packaged-mode `chrome-extension` suite), `LONG_SESSION_COMPILES` (long-session needs at least 5), `CONTINUOUS_PROFILE`, `HYBRID_RESULT_FILE`, `CANDIDATE_BUNDLE`. Run one suite at a time; synthetic-account projects left on staging are tolerated (section 6).


## 10. Architecture and design reference

### 10.1 Architecture summary

```
Chrome tab (CE+ editor, OT, file tree, PDF.js; extension pages run packaged code only)
   |-- IndexedDB project store + recovery           local project, always works offline
   |-- BusyTeX compiler in a Worker                  offline compile, no TeX install
   |-- File System Access folder handles             optional original-folder saving (10.9)
   |-- WebRTC data channels + MQTT WSS signaling     internet rooms (10.4)
   '-- native messaging  com.cenker.latex_local --> latex-local-host (one Rust binary)
         TeX (sandbox-exec) | LAN relay | agent bridge + Unix socket | research sandbox | GitHub (curl, Keychain)
VS Code agent --stdio MCP--> latex-local-host mcp --Unix socket--> helper started by Chrome --> editor tab
```

Constants across sections: one Chrome host name; the first message of a connection binds it to one part; the helper opens no TCP port for agents; whatever a remote party sends is data, never code; Python/R/Jupyter stay local and off the online path; project content stays on participants' computers or in the owner's private GitHub repository.

### 10.2 Shared Rust core and the one helper

- **`latex-core` (`runtime/core`):** one crate, compiled to `core.wasm` for the browser (`core.mjs` loader, frame = u32 header length + JSON + bytes; built by `scripts/build-core.mjs`, run first by `npm test` and `package.mjs`) and linked natively by the helper. Modules: `zip` (RC-01), `synctex` (RC-02), `transfer` (RC-03), `store` (RC-04), `collab` (RC-05), `policy` (RC-06), `github` (RC-07), `pkg` (RC-08), `ot` (RC-09). All nine moved on 9 December 2026 (user: "go full rust … for the parts that we wrote in the plan"). Whole-file SHA-256 stays on Web Crypto; RSA verification and `xzwasm` stay in JS; UI, editor, IndexedDB, WebRTC, file I/O and key custody stay in their hosts. Wasm obeys 10.4.1's executable-provenance and CSP rules.
- **One helper (`latex-local-host`, 10 December 2026):** the former `latex-local-lan`, `latex-local-agent` and `latex-local-research` are modules of `runtime/chrome-extension/native`; one Chrome host name `com.cenker.latex_local`. The first message of a connection binds it to one part (`native/src/route.rs`: `agent_serve` → agent bridge; `research_*` → research sandbox; `addresses open admit drop connect close send` → LAN relay; everything else, including `github_*`, → TeX/GitHub), and only when Chrome starts it for the extension's own origin. Subcommands: `mcp`, `remove-vscode`, `research-run`. 1.40 MB instead of 2.50 MB for four binaries. The installer removes the old three host names and binaries and re-points agent configurations.

### 10.3 LAN: simpler setup (SU-03, built 10 December)

One installer for all Chrome-family browsers (Chrome, Beta/Canary, Chromium, Edge, Brave, Arc — Arc's path unverified); the macOS firewall changes only after a typed `y`; a double-click uninstaller; "Show QR code" for the join link; the campus/dorm note with "Use an internet link instead". **Pass:** install/uninstall on a clean profile leaves nothing registered; the QR decodes to the exact link.

### 10.4 Internet rooms

#### 10.4.1 Behaviour (decision of 20 November 2026; binding)

1. **Share:** the extension creates a random room ID, room key material and an owner key pair. The link (`#room=`) carries only public room identity. The passcode is entered separately. No passcode, key or token in a URL, log or localStorage.
2. **Join:** paste link + passcode, find online peers, download a digest-verified snapshot (source and binary), then join the live native OT session with carets and session names. `#join=` links are LAN-only.
3. **Coordination:** the first online peer orders edits. Failover establishes one authenticated coordinator epoch and a shared confirmed history and deduplicates resubmitted operations. A stale coordinator must never overwrite history. Restricted participants keep Stage 2's session-only limits.
4. **Ownership:** the creator owns the room. The owner signs the member/role list and every peer verifies the chain, so a coordinator cannot promote itself. Transfer needs the recipient's signed acceptance. There can be an optional backup owner; without one, permissions freeze while editing continues. Revocation = new signed list + key rotation, and the UI says a removed person keeps any copy already downloaded.
5. **Forks:** copies edited apart are detected on reconnect and reconciled explicitly, with both versions kept. Never overwrite automatically.
6. **Compilation:** each peer compiles locally. Missing packages are shown. No compile job leaves a peer.
7. **Current transport:** WebRTC data channels (`p2p-transport.mjs`) with signaling over the three approved MQTT WSS hosts and Google STUN (`p2p-providers.mjs`). TURN is not configured. Join budget is 31.5 s (CONNECT + FIND + OPEN_TIMEOUT + 1 s); LAN stays at 15 s.

**ONLINE-SEC-01 — user requirement, 19 November 2026; binding on every Stage 3 piece.** Read "server" as any peer, coordinator, signaling or relay service. Assume it, or any member, is hostile. The worst permitted outcome is loss, leak or alteration of project documents held by the server; no participant PC may be compromised and no local file that the user has not deliberately uploaded may be read, listed, written or executed through the server or another member. Everything received from the server or a peer (source, assets, job manifests, results, messages, scripts, URLs, file names) is untrusted data. Enforce on the client; server checks do not count:
- **No server code in privileged contexts.** Extension pages run only packaged code (`script-src 'self'`); never load or `eval` server-supplied script/HTML there. Keep `externally_connectable` absent so a server-served page cannot message the extension or helper. Native messaging stays restricted to the extension origin and fixed commands; no command may take a server-chosen absolute path, executable, argument list or environment.
- **Untrusted compilation only in a qualified sandbox.** Server/peer jobs run in BusyTeX inside a browser Worker (network limited to packaged public assets) or in the native helper's existing deny-default `sandbox-exec` profile (`runtime/chrome-extension/native/src/tex.rs`: reads only system paths, the selected TeX tree and the job directory; writes only the job directory; no network; `-no-shell-escape`, `openin_any/openout_any=p`, cleared environment). Never run received jobs with an unconfined system TeX; platforms without a qualified sandbox (currently all except macOS) cannot contribute native jobs. Bound CPU time, memory, disk and output size per job so required contribution cannot exhaust the PC.
- **No server-provisioned executables.** Runtime "provisioning/enrollment" (S4-05) may not download or install binaries, WASM, packages or TeX trees chosen by the server. Executable assets come only from the signed extension/helper package, pinned by digest in that package; updates come only through the store/signed release channel.
- **Python/R/Jupyter stay local and off the online path.** Never enrolled in online work; never run because content arrived, opened or synced. Execution consent binds to the exact code digest and is asked again after any remote change. Remote members cannot trigger, select or observe another device's execution. Execution remains unavailable unless the confinement qualified in RESEARCH-RUNTIME-01 denies home-directory reads, credentials and network.
- **Local files only by explicit user action.** Uploads only from files/folders the user picks for that project; no background directory access, persistent broad file handles or server-requested reads. Downloads/exports are written only to a user-chosen location, file names sanitized (no paths, `..`, control or reserved names), archives checked against zip-slip/zip-bomb limits, nothing auto-opened or executed. Render PDFs with `isEvalSupported: false` (already set in `runtime/browser-recovery/`) and rich outputs as inert sanitized content.
- **Peer/LAN route.** The direct route carries only bounded, authenticated sync/job messages; the helper exposes no file-serving, shell or debug endpoint and listens only while a session is active.
- **Tokens.** Online session tokens are scoped to the server, short-lived, never in URLs/localStorage/logs; a server breach must not yield credentials usable on the PC or other services.
Pass: with a malicious peer, coordinator, signaling service and relay, attempt to read planted canaries (`~/canary-secret.txt`, `~/.ssh/canary`) via `\input`/`\openin`/`\includegraphics`, absolute and `../` paths, symlinks in archives, shell-escape/`\write18`, network exfiltration, zip bombs, malicious export names, crafted PDFs/rich outputs, forged native-helper messages, supplied binaries and remotely triggered Python/R or package installation. Pass only if no canary content or listing leaves the machine, nothing is written outside the job/chosen locations, nothing executes outside the sandbox and resource caps hold. **A failure blocks internet mode**; Stages 1–2 are unaffected.

### 10.5 Shared-use improvements SU-01…SU-12 (user, 25 November 2026)

State of each row: section 3. SU-03 is in 10.3. SU-01's TURN/443 rung is dropped (user, 11 Dec: no paid relay); the other rungs stand.

| ID / weight | Improvement | Extends / test | Pass check | Stop / not allowed |
|---|---|---|---|---|
| SU-01 / 10 | Layered fallback: (1) direct WebRTC; (2) relay over TLS port 443 (TURN, or a relay that carries only ciphertext); (3) the approved MQTT broker as an encrypted message relay. End-to-end encryption means no relay sees source, passcode or names. The editor shows the active path (direct, relayed, broker) and why a better one failed. | S4-01, S4-02 / P2P-T02 | Each rung is reached when earlier ones are blocked (simulated UDP block, strict NAT); captured relay/broker payloads hold no source, passcode or names; indicator matches the real path; bounded queue on the broker path. | Broker rung uses only the approved broker. A TURN/443 provider needs user approval and a hard spending cap first. No cleartext fallback. |
| SU-02 / 4 | "Test my connection" preflight: link type (`#join=` LAN vs `#room=` internet), broker reachable, STUN answers, data channel opens, owner tab open. Plain messages ("this network isolates devices, use an internet link", "UDP is blocked, using relay") replace the generic one. | S4-01 / P2P-T02 | Each cause gives its own message in deterministic tests; preflight sends no project data or credentials. | No claim that diagnosis fixes reachability. |
| SU-04 / 5 | Faster handover: short heartbeats, a pre-elected successor already holding the replica, a shorter takeover delay. | S4-04 / P2P-T05 | Pause ≤ 5 s p95 over repeated crash runs; every edit exactly once; no stale overwrite. | No correctness weakening to hit the target. |
| SU-05 / 10 | Rejoin gaps: rename while away shown as a rename, not delete + add; unsent edits in the open file kept; same-size binary replacement detected by hash; away participants listed so the owner can downgrade them; new-room "keep" detects an edit made in the old room. Plus a full reconciliation screen for two groups that edited apart (both versions kept, user chooses). Covers the LAN gaps too. | S2-03, S2-05, S4-06 / P2P-T06 | A test for each gap that fails before the fix and passes after; reconciliation never auto-overwrites. | Data-loss path: crash/interruption tests; copies only. |
| SU-06 / 6 | Ownership UI over the existing crypto: owner, backup, pending transfers, per-person rights, removed-person note; verify owner-key persistence across reload. | S4-05 / P2P-T03, T04 | Every membership action is reachable in the UI; after a reload the owner key still works and stays non-extractable. | Ask the user before designing buttons/menus/panels. |
| SU-07 / 4 | Hardening beyond S4-09: forged, replayed and stale frames; resource exhaustion; documented SDP/ICE metadata exposure to signaling; passcode/keys absent from payloads and logs. | S4-09 / P2P-T07 | ONLINE-SEC-01 pass. | Failure blocks internet mode. |
| SU-08 / 8 | Snapshot transfer chunked, resumable and deduplicated by content hash; kept apart from cursor/edit traffic; backpressure against slow peers. | S4-03, S4-02 / P2P-T01, T02 | An interrupted join resumes without resending verified chunks; a large figure does not push edit latency past SU-09's budget; a slow peer stays bounded. | A partial snapshot is never exposed as a project. |
| SU-09 / 5 | Comments, tracked changes and chat checked in both modes; edit-to-peer latency measured (p95 ≤ 300 ms); presence survives reconnect and handover without flicker. | S4-03, S4-04 / P2P-T05, T08 | Converges in LAN and internet rooms; latency recorded. | Record misses and causes. |
| SU-10 / 4 | Internet rooms: show a peer's missing package and offer the in-app installer. LAN: two-device fairness and a "who is compiling" status. | S4-08, S3-03 | The missing-package case shows the package and the installer offer; no job leaves an internet peer. | Install only after user approval. |
| SU-11 / 5 | Copy holders merge offline edits back explicitly; a room with nobody online reopens from the local copy with a visible "offline" status and syncs at the next meeting. | S2-04, S4-07 / P2P-T06 | Offline reopen → edit → explicit merge, with no overwrite. | Persistent GitHub flow is Stage 6 (6B), replacing S6-04. |
| SU-12 / 6 | Network matrix: home Wi-Fi, phone hotspot, carrier-grade NAT, campus/dorm, UDP-blocked; each with join, edit, leave, rejoin, handover, local compile. Record join time, latency, relay share, memory, failure causes; list unsupported paths. | S4-10 / P2P-T08 | Matrix filled from physical devices. | One-Mac runs do not count. |

### 10.6 Release and size

#### REL-01 — download the latest version from GitHub (4 points, postponed by the user, 1 December 2026; to follow the two-Mac tests)

- **User request:** "I want to be able to download the latest version through github … maybe you can look at data file viewer's repo. Skip creating a detailed readme for now."
- **Design (Codex, 25 November 01:38 CET):** copy Data File Viewer's numbered GitHub Releases (`v0.1.2 — macOS arm64`, marked Latest). Attach the tested Chrome/macOS ZIP and add one README link to `releases/latest`. Retire the planning-only publisher (`build.yml` job `release`, `scripts/publish.mjs`, the "Planning prerelease (77e2c9a7b099)" release) so it cannot replace the app download.
- **State:** nothing published. `main` is `718b1c4`; all delivered work is on `work/agents-20261201`.
- **Ask the user first:** which branch becomes `main`; which version/tag; confirm the ZIP contains only the built extension.
- **Steps:** (1) `git fetch origin main:refs/remotes/origin/main && git merge-base --is-ancestor origin/main HEAD`; a non-zero result means stop and report. (2) Replace the publisher with a versioned release (tag `v<manifest version>`, ZIP asset, Latest; `contents: write` only on that job). (3) Add the README link. (4) Run the repository checks once. (5) Run the secret check on the diff, the history to `main` and the unpacked ZIP. (6) After the user's answers: push, let CI publish, verify the asset SHA-256 equals the tested ZIP and that `releases/latest` resolves to it.
- **Failure/rollback:** keep the planning prerelease and the installed package. Delete only a new release/tag this step created. Remove the worktree after its branch is pushed and verified.

#### SIZE-02 / SIZE-03 — package split and memory release (12 points) `[DFV]`

- **Baseline (SIZE-01):** installed 722,049,254 B; median browser process-tree RSS ≈ 1,540 MiB in use.
- **Part (b), done:** old PDF pages/canvases outside the visible window and idle compiler/worker buffers are released; measured idle footprint about 2.2 → 1.07 GiB, first compile after a release +1.3–1.7 s.
- **Part (a), built and merged 11 Dec; the `packages` suite (19) passes on it (user decision 11 Dec, section 6):** reuses the signed TeX Live package installer (`runtime/packages/store.mjs`). Each install asks Cache or Download for offline, with Remember my choice; each package record carries `keep` (records without it are offline). Offline makes its installed dependencies offline and asks the browser for persistent storage; Cache is refused while an offline package needs it. Cached packages are removed oldest first when they pass 512 MB or storage is over 90% of quota (never one another package needs, never during another install). Settings › Packages: per-package Cache/Offline, Cache/Offline totals with Clear cache, and the default for new libraries (Ask each time / Cache / Offline, kept in `localStorage`). Check: `test/browser/packages.browser.mjs` (new SIZE-02 (a) step; install buttons renamed). The compiler bundles shipped in the package are unchanged (install size stays about 722 MB).
- **Size analysis (11 Dec, the installed build, 708 MB; its SOURCE.txt names `f624530`, earlier notes said `d20627b`):** the three BusyTeX tiers are nested: `texlive-recommended` holds every file of `texlive-basic`, `texlive-extra` every file of `texlive-recommended` (7,185 ⊂ 13,236 ⊂ 23,883 files), and the pipeline loads them on top of each other (`reload_module` adds tiers, it never swaps), so 294 MB on disk and up to 294 MB of LZ4 data in memory are duplicates. Only 24–27 files differ between tiers (ls-R, font maps, `.fmt`, logs). Deduplicated delta tiers (basic + recommended-only + extra-only, the differing files kept in the higher tier, and loading a tier always loads the tiers below it) are estimated from the LZ4 ratios at about 355 MB instead of 636 MB of `.data`: install about 430 MB, and memory equal or lower in every tier combination. Other levers: AFM metrics (34 MB uncompressed, read by no engine except LuaTeX for Type 1 fonts by file name); large icon/emoji PDFs in extra (openmoji, twemojis, hwemoji, tablericons, vscodeicons, bootstrapicons, realhats; about 40 MB) or the whole extra-only tier (about 163 MB) moved to on-demand CTAN installs (Cache/Offline); non-TeX assets 3–6 MB (old helper binaries, CE+ teaser GIF/MP4, a possible second PDF.js copy). Rejected again: gzip/brotli over the LZ4 `.data` (SIZE-01: +342 MiB RSS).
- **SIZE-03, built and merged 11 Dec; `compiler-bundles` and `packages` pass on the new build; the size and RSS comparison has not been run (user chose A, B, C1, D; C2 not chosen):** `runtime/chrome-extension/dedupe-tiers.mjs` rewrites the three tiers at package time (each holds only files whose bytes differ from the tier below; AFM and the icon packs utfsym, openmoji, worldflags, hwemoji, twemojis, tablericons, vscodeicons, bootstrapicons, realhats, lucide-icons, figchild, euromoney left out and removed from `texlive-*.txt`, so the installer offers them from CTAN with Cache/Offline), re-encodes with the runtime's own MiniLZ4 and replaces a tier only after every kept file reads back byte-identical. `patchTierClosure` (sdk-patch.mjs) makes a higher tier load the lower ones first. The service-worker manifest entries of the changed files are recomputed. CE+ track-changes promo media excluded. Estimate: install about 350 MB (from 708). Checks for the test round: `test/dedupe-tiers.test.mjs`; the package build's own read-back; every compile browser suite, the packages suite (an icon pack installs from CTAN) and the memory protocol, against the previous build on the same fixtures.
- **Measure in one pass, same machine and fixtures as the current package:** installed/ZIP bytes, cold/warm first PDF, median and peak RSS over a long session (repeated compiles, a 100+ page PDF), optional TikZ + BibLaTeX/Biber, offline main/fault/export/recovery/navigation.
- **Pass:** memory falls measurably with no compile, offline or package regression. Reject any size gain that raises RSS or latency. Two more aggressive cuts (115 MB / 181 MB) were rejected earlier for exactly that.

### 10.7 Stage 5 — VS Code AI agents suggest edits through the Chrome extension

#### Request, purpose and boundaries

- **User request, 1 December 2026, verbatim:** "Add to the plan of latex that we shall be able to make the vscode's AI agents to access the chrome extension and make the AI agents capable of editing directly with the extension".
- **User decisions, 1 December 2026 (second message), verbatim:** "yes it can use a local thing. maybe a thing like AI recommends this and we approve or disapprove like code suggestions in the vscode. everyone can use AI thing (but not people who do not have tex distribution and connect via LAN) but we should record in the history which is wrote directly and which is AI." Binding reading: (1) the local Unix socket is approved; (2) an agent never changes the project by itself: it suggests, a person approves or rejects; (3) the owner and every participant may use agents, except a person who joined over LAN and has no TeX distribution on their computer; (4) the history records for every change whether it was typed directly or came from AI.
- **What the user does:** keeps a project open in LaTeX Local in Chrome, turns on agent access for that project, and asks an agent in VS Code "shorten section 2 and fix the compile error". The agent reads the real project; its suggestions appear in the editor as removed/added text with Approve and Reject, one by one or all. Approved text becomes a normal edit, the PDF updates, ⌘Z undoes it, and the history marks it as AI.
- **Agents in scope:** Claude Code and Codex (both installed as VS Code extensions on this Mac, observed 1 December 2026) and VS Code's built-in agent mode (Copilot; not installed here). All three are MCP clients, so one MCP server covers them. Any other MCP client may work; only tested ones are claimed.
- **Not in scope:** a VS Code extension or VSIX of our own; editing the page by simulated clicks or browser automation; an AI model, API key or chat inside the Chrome extension; mirroring the project to a folder on disk; agent access to projects not open in a tab; Connected mode (the CE+ server); binary/image upload by the agent; Windows; changes to agents' models or settings beyond registering the server.
- **Cost and privacy:** no paid API, account or network service is added. What an agent reads goes to that agent's own provider under the user's existing agent account; the enable control says so.

#### Design

Since 10 December 2026 the agent bridge is part of the one helper: Chrome reaches it through `com.cenker.latex_local` (first message `agent_serve`), and agents launch `latex-local-host mcp`. Read `latex-local-agent` and `com.cenker.latex_agent` below as those.

```
VS Code agent ──stdio (MCP)── latex-local-agent mcp ──Unix socket── latex-local-agent (native host) ──native messaging── editor tab
```

- **One Rust binary, two modes.** `runtime/chrome-extension/agent/` → `latex-local-agent`. Chrome starts it as native host `com.cenker.latex_agent`; the agent starts it with the argument `mcp`. Chrome cannot be dialled into and a native host is started only by Chrome, so the two processes meet on a local Unix socket. This needs no TCP port, no change to the extension's CSP and no `externally_connectable`.
- **Socket:** `~/Library/Application Support/LaTeX Local/agent/<random>.sock`, directory 0700, socket 0600, peer user ID checked with `getpeereid`. It exists only while a tab has agent access on; each such tab has its own host process and socket. The MCP side lists the directory and removes sockets that refuse connection. macOS limits a socket path to 103 bytes: refuse with a clear error if the home path is too long.
- **The tab does the work.** `extension/agent.mjs` (new) calls the editor's existing functions; the Rust binary only validates and forwards bounded messages and holds no project state. Expose a narrow context object from `recovery/native-workspace.mjs`, next to the existing research `context`, instead of reaching into its internals.
- **Suggestions are not document text.** A pending suggestion lives beside the document (file, version, old text, new text, agent, requester), is drawn as an editor decoration, and is never saved as source, compiled, or sent to other participants before approval. `lan-ot.mjs` refuses tracked-change components, so CE+ tracked changes are not used as the carrier; reuse their packaged look where practical. Positions follow later typing; a suggestion whose old text was changed becomes "outdated" and cannot be approved, only rejected or requested again. Pending suggestions survive a reload for a normal local project and stay in memory only for a joined session.
- **Who approves (assumption):** the person whose agent made the suggestion sees it and decides. After approval everyone sees it as an ordinary edit with its AI mark.
- **An approved suggestion uses the native editor's document, not storage.** For an open document, use `editor.facade.cmChange([...])`, as the existing "Save recovered text locally" button does, so the text goes `applyOtUpdate` → `api.save` (alone) or `lan.edit` (sharing), with undo, autosave, autocompile and other people's carets working as they do for typing. Never call `api.save` on an open document: it would fork the editor's version. For a document with no editor attached, use `api.save` with its revision when alone; when sharing, use the same ordered log (`lan.join`/`lan.edit`, `diff` from `lan-ot.mjs`).
- **Authorship (AG-07).** Every change carries a source: `direct`, or `ai` with agent name, requester and approver. Changing approved text afterwards is the person's own direct change (Edit removed by the user, 1 December 2026). The editor buffers typing, so an AI change could merge with pending typing into one operation and lose its mark: flush first, require no buffered operations (`hasBufferedOps`), apply the approved change alone, and flush again before typing continues. In shared sessions add the field to the ordered log entry (`lan-sync.mjs` `{id,by,ops}`, `p2p-replica.mjs`, snapshots and rejoin); the owner accepts only the two known values. An older peer without the field must be refused with "update the extension", never recorded as `direct`.
- **History does not exist offline today:** the native History button is hidden and `/latest/history` returns no changes. Keep a per-project append-only record in a separate IndexedDB database (`overleaf-local-history`), not an upgrade of `overleaf-local-projects`: a version bump there would stop the previous app and `background.js` (both open version 1) from reading projects after a rollback. Because the two databases cannot commit together, write the entry with before/after digests first, then the text, and reconcile on open; an unmatched entry is shown as "not saved", and text with no entry as "unknown origin", never guessed. Group consecutive typing into one entry; bound size by compacting old text detail while always keeping the authorship ranges.
- **History view:** list by time, person and source with the change itself, filter "AI only", and per-line authorship in the editor. Undoing an AI change is recorded as that person's direct action. Export and "Save a copy" include the history. Where a joined participant may not keep a copy, their history stays in memory like the source.
- **File operations** reuse `fsChange` in `native-workspace.mjs`, which already routes to `lan.fs` when sharing and `fsApply` otherwise. `remove` already keeps a restorable copy in "Deleted files".
- **Compile** reuses the editor's compile route and returns `compileLog`; PDF pages reuse the packaged PDF.js; navigation reuses `forward`/`backward` from `project-compile.mjs`.
- **Alternatives compared (reading only, not measured):** a localhost WebSocket server (a port any web page can probe, needs a token and a CSP entry); Chrome debugging protocol or browser automation (full browser control, fragile, edits bypass OT); folder mirroring through the File System Access API (two copies, conflicts, and it breaks the session-only rule for shared projects); a VS Code extension (serves one editor only, excluded product). MCP over stdio with a Unix socket is the smallest that meets the request. `rmcp` (the Rust MCP SDK) brings an async runtime for roughly a dozen stdio messages, so start from `serde_json` + `libc`, both already pinned by the helpers; adopt `rmcp` only if a tested client needs a protocol feature that the small implementation lacks.
- **Limits to design for:** Chrome accepts at most 1 MB per message from a native host, and the store accepts at most 2,000,000 characters per text file. Split or page anything larger, and refuse with a message rather than truncating silently. Nothing may be written to the MCP process's stdout except protocol messages.

#### Agent tools (complete list; anything else is refused)

| Tool | Behaviour |
|---|---|
| `list_projects` | Open projects with agent access on: id, name, main file, compiler, shared or not. |
| `list_files` | Paths, kind, size, revision. |
| `read_file` | Text with line numbers and a version token; optional line range. Includes unsaved typing. |
| `search` | Literal or regex matches with path and line; bounded time and results. |
| `suggest_edit` | Proposes replacing exact `old_text` with `new_text`; several replacements per call form one suggestion that can be approved whole or per change. `old_text` must match exactly once unless `replace_all`. Needs the version token; a changed range is refused with the current text, never forced. Returns "waiting for approval" at once and does not block. |
| `suggest_create`, `suggest_rename`, `suggest_delete` | The same approval for file actions. Text files only; existing names refused; deletion is recoverable; the main file cannot be deleted. |
| `list_suggestions`, `withdraw_suggestion` | State of this agent's own suggestions (waiting, approved, edited, rejected, outdated) and taking one back. There is no tool to approve: only a person in the editor can. |
| `compile` | Compiles the approved text only (pending suggestions are not in the PDF). Starts or joins the current compile, returns success or errors with file and line, plus the log tail. |
| `view_pdf` | One page as an image, plus its text, for the last compiled PDF; says when the PDF is older than the source. |
| `locate` | Source line → PDF position, or PDF position → source line. |
| `get_cursor` | The file, line and selection the user is on, so "fix this paragraph" works. |

Deliberately absent: running Python/R/Jupyter cells, installing TeX packages, sharing/joining/permissions, changing settings, reading other projects, exporting to disk, shell or arbitrary JavaScript.

Added with GH-07: read-only `list_checkpoints`, `read_checkpoint_file`, `compare_checkpoint` (30 calls per minute) and `suggest_restore` (ordinary suggestions).

#### Acceptance steps

**Milestone AG-A — "an agent in VS Code suggests edits; I approve or reject; history shows which is AI"** (estimate 3–4 working days)

| ID / depends | Actions and paths | Pass check | On failure |
|---|---|---|---|
| AG-01 / none (socket approved) | New crate `runtime/chrome-extension/agent/` (modes above; MCP `initialize`, `tools/list`, `tools/call`, cancel, ping; `serde_json`, `libc`). Extend (including the agent configuration of Q2) `scripts/install-lan-helper.sh` and `runtime/chrome-extension/package.mjs` to ship, register and uninstall it. Fix the existing uninstaller gap at the same time: it leaves the `com.cenker.latex_research` registration behind (unless LB-01 has already done so). Keep the shared `allowed_origins` extension ID. | `cargo test` for framing, size limits, malformed JSON, stale sockets, wrong user ID; install then uninstall in an isolated HOME leaves nothing, including agent configuration: synthetic Claude, Codex and VS Code files with other entries, comments and odd formatting keep every other byte after install, reinstall and uninstall; a malformed file is refused untouched; an interrupted write restores the original; `tools/list` answers with no tab open, and `list_projects` then returns an empty list with "open a project and turn on agent access". | Keep existing helpers working; ship nothing until fixed. |
| AG-02 / AG-01; Q3 | `extension/agent.mjs` and its control; context object in `recovery/native-workspace.mjs`; `list_projects`, `list_files`, `read_file`, `search`, `get_cursor`. Access is off by default, per project, per tab; it ends when the tab closes, reloads or the user turns it off. A visible indicator shows while it is on and when an agent acts. Acknowledge `runtime.lastError` (see HOSTERR). | Real Chrome: off → every call refused; on → reads match the editor byte for byte, including unsaved typing and Türkçe/surrogate pairs; off again → the socket is gone. | Leave access off; report the cause. |
| AG-03 / AG-02; Q3 | The suggestion tools, store, editor decorations and Approve/Reject (each change, all; keyboard reachable and screen-reader labelled). No Edit on a suggestion (user, 1 December 2026: “delete edit, I can accept and then edit”). Approve is one undo step through `facade.cmChange`. Check the editor's version and apply in the same synchronous turn. Refuse while `savingHeld` is true or while the user lacks edit permission. The earlier pre-edit recovery copy is dropped: approval and AG-07's before/after record replace it. | Nothing reaches source, storage, compile or peers before approval. Approve/reject/withdraw in open and not-open files; typing inside and beside a suggestion (no lost or doubled character; outdated detected); overlapping suggestions; 200 suggestions; reload mid-approval; storage quota failure; second tab on the same project; undo/redo; autosave and autocompile fire once. Final text equals the expected text exactly in every case; an agent cannot approve its own suggestion by any tool. | Any lost or altered character, or a change without approval, blocks the milestone; disable suggestions and keep read-only until fixed. |
| AG-07 / built with AG-03 | Source field from editor to storage and shared log; history database, History view and per-line authorship; export/import. Paths: `recovery/native-workspace.mjs`, new `extension/history.mjs`, `lan-sync.mjs`, `lan-host.mjs`, `lan-guest.mjs`, `p2p-replica.mjs`. Existing projects start with one "before history" entry. | Mixed typing and approvals at speed: every character has the right source, checked against a scripted oracle; AI, AI-edited, direct, undo/redo, paste, rename, delete/restore, file import and merge-back all recorded (no “AI-edited”); crash between entry and save shows "not saved"; record survives reload, export/import, handover and rejoin; an old-format peer is refused; the previous app still opens every project afterwards. Report disk growth over a long session. | Wrong or missing marks block AG-03 as well. Never fill in a guess. |

**Milestone AG-B — "the agent fixes errors and checks the PDF"** (estimate 1 day)

| ID / depends | Actions and paths | Pass check | On failure |
|---|---|---|---|
| AG-04 / AG-03 | `compile`, `view_pdf`, `locate` over existing functions; works while autocompile is on or off; never a second concurrent compile. | An agent's approved suggestions repair a seeded undefined-command error and a multi-file error; a stale PDF is labelled; stop/cancel works; the normal offline compile/navigation browser suites still pass. | Drop only the failing tool; suggestions stay. |

**Milestone AG-C — "safe with other people and bad input; set up in every agent"** (estimate 1–2 days)

| ID / depends | Actions and paths | Pass check | On failure |
|---|---|---|---|
| AG-05 / AG-04; Q4 | Shared sessions: approved suggestions go through the ordered log and appear as "<name> (AI)". Who may use agents: the owner; every internet participant; a LAN participant only if this computer has a TeX distribution, meaning the existing TeX helper (`texHost().status()` in `lan-compile.mjs`) reports a chosen folder with at least one engine. Helping to compile for others is not required, and packages installed in the browser compiler do not count. Without it the control is off and says why; every tool is refused. Recheck when access is turned on and before each suggestion. Suggesting needs edit permission. Participants without copy permission are refused (Q4). Revocation or downgrade cuts access immediately. Peers cannot see, enable or call the channel. | Two profiles on one Mac: concurrent owner, guest and approved agent edits converge exactly with the same authorship on both sides; LAN guest without TeX refused, with TeX allowed, TeX removed mid-session refused at the next call; internet guest without TeX allowed; excluded or restricted guest → no source reaches the socket (scan for planted markers); downgrade mid-call refused. Hostile checks: project text telling the agent to run commands, `../` and absolute paths, control characters, oversized/flooded/slow messages, forged socket files and symlinks in the agent directory, a web page trying to reach the helper, another extension ID trying to connect. Add these cases to ONLINE-SEC-01 (SU-07). | Block agents in shared sessions; single-user use stays. |
| AG-06 / AG-05; Q2 | Automatic setup by the installer (Q2), plus short text in `INSTALL.txt` for a manual fallback, checked against each vendor's current documentation first. Expected forms, unverified: Claude Code `claude mcp add --scope user latex-local -- "<binary>" mcp`; Codex `[mcp_servers.latex_local]` in `~/.codex/config.toml`; VS Code `servers` entry of type `stdio` in the user `mcp.json`. No secrets in any entry. Mark read tools with `readOnlyHint` and deletion with `destructiveHint`; the agent's own approval prompts stay in charge. Do not place the server in a mode that auto-approves its tools. | From VS Code on this Mac: Claude Code and Codex each complete "read, suggest in two files, approve one and reject one, compile, fix an error, undo, check history" on a synthetic project; Copilot is tested if the user installs it, otherwise listed as untested. Full repository checks plus committed-input build/package; secret scan of diff, history and package. | Claim only the agents that pass. |

**Budgets (targets, unmeasured; measure in the AG-06 pass):** `read_file`/`suggest_edit` round trip p95 ≤ 100 ms on a 200 KB file; editor typing latency unchanged with access on and idle; helper binary ≤ 1 MB; idle helper memory ≤ 10 MB; no added startup cost when access is off (the module loads on demand, like the research tools).

#### Security and data rules (binding)

- Project text is untrusted data for the agent. The tool list and the person's approval, not the prompt, are the protection: no tool executes code, installs anything, reaches another project or changes who can see the project. An agent's own shell and file tools are outside our control; say so in the setup text.
- A process running as the same macOS user could use the socket while access is on. File permissions and the peer check keep out other users, not the user's own malware; mitigations are off by default, per tab, visible indicator, and nothing changes without approval in the editor. State this limit; do not claim more.
- No project text in helper logs, crash files, settings or on disk. Errors sent to the agent carry no paths from outside the project.
- Authorship is recorded honestly by this software, not proven: text pasted from a chat window, or a modified client, can still be marked direct, and the LAN TeX check runs on the participant's own computer. Say so in the history help; do not call it AI detection.
- The helper opens no network connection and no TCP port. The existing LAN/internet rules are unchanged.
- Originals: agents reach only the copy in the open editor. Never point tests at the user's real projects or browser profile.

#### Decisions (all closed)

- **Decided (user, 1 December 2026):** local socket allowed; suggest-then-approve instead of immediate edits; everyone except LAN participants without a TeX distribution; history separates direct and AI. These replace the earlier recommendations.
- **Q2 decided (user, 1 December 2026: "B is better"):** the installer adds the server to the configuration of each supported agent it finds. Rules: use the agent's own command where it has one (`claude mcp add`, `code --add-mcp`), otherwise edit the file; add or update only the `latex-local` entry and leave every other byte as it was; skip an agent that is not installed and refuse a file that does not parse. Before a direct edit, keep a 0600 copy, write to a temporary file, rename, read back and parse, restore on any failure, and delete the copy after success. Never print, log or copy elsewhere the file's contents (it may hold keys). Uninstall removes only that entry. Say at the end which agents were set up.
- **Q3 decided (user, 1 December 2026: "yes the button suggestion is good"):** on/off in Settings → This computer plus a small chip beside "Local only"; Approve/Reject beside each change in the text, with Approve all/Reject all in a toolbar menu; History back in its usual toolbar place. Show a picture before building.
- **Q4 decided (user, 1 December 2026: "For second, A"):** a participant without copy permission cannot use agents unless the owner allows copies, because an agent sends what it reads to its provider. Every tool is refused and the control says why.
- **Q5 decided (user, 1 December 2026):** Stage 5 first in the work order (now moot: all stages are built).

### 10.8 Stage 6 — persistent GitHub projects

#### Objective

**Request — 8 December 2026:** replace S6-04 with optional private GitHub storage for individual projects and persistent collaboration. Local editing, compilation and recovery stay primary and work offline; P2P remains the real-time transport. GitHub is required only for projects whose participants want independent persistent access when every other participant is offline. No dedicated application server, new paid infrastructure or background external service. No arbitrary existing-repository connection in the first version. Ordinary use asks for account consent and a project name, not Git commands, branches or tokens.

**Implementation choices (GH-01, 8 December 2026):** GitHub App with device flow (public client ID only, no secret shipped; refresh by `grant_type=refresh_token`); credentials in the native helper through macOS Keychain (`security-framework`, service `com.cenker.latex_local.github`); HTTP through `/usr/bin/curl` with the request on stdin (`--config -`, never argv), host allowlist `github.com`/`api.github.com`; journal `github.json` (0600) beside the helper's settings records each project UUID → repository id before any request; personal repositories (decision of 9 December).

#### Binding behavior and architecture

- **Consent/provisioning:** enable per project through Settings, explicitly explaining third-party private storage and upload contents. Automatically create, initialize and configure a new private repository with a user-chosen name after authorization. Track provisioning durably so retry after an uncertain API response discovers/verifies that same repository rather than creating another. Keep a stable project UUID plus GitHub's immutable repository ID; names, account names and live room IDs are not identity or authority. A duplicated UUID in another repository is an untrusted collision, not permission to link or overwrite local data.
- **Authentication:** compare GitHub Apps and supported device/public-client flows against both initial provisioning and restart/refresh. Never ship a confidential client secret, app private key or shared admin credential. Keep persistent access/refresh credentials in the native host's protected OS credential store (macOS Keychain for this target), with bounded in-memory use; serialize refresh rotation and handle interrupted credential writes. No credentials in browser persistence, project files, URLs, logs, sync queues, messages or agent responses. Browser requests name only an authorized bound project/operation; native code constructs allowlisted GitHub requests and rechecks authorization, rather than acting as an arbitrary URL/token proxy. Lack of the secure helper can require sign-in again; it must never cause plaintext token storage or stop offline editing.
- **Ownership/access:** support multiple application owners and automated invitations/removals only where the connected accounts' real GitHub powers permit. Organization repositories are a candidate for shared administration, not an automatic organization creation decision. Personal repositories have a single owner and collaborators with write access, so they cannot silently provide equal administration or persistent read-only roles; organizations offer additional roles. These constraints are documented in [personal repository permissions](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/repository-access-and-collaboration/permission-levels-for-a-personal-account-repository) and [organization roles](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization). Create a capability matrix before granting access: owners, copy-permitted readers/editors, sync publishers and session-only restricted guests. Anyone without copy permission receives no repository access. Direct GitHub write/admin powers also bypass application-only push/settings controls; never promise a narrower security restriction than the repository actually enforces. Invitation acceptance and installation/org approval remain explicit when required. Reuse existing signed authority and revocation rules; persistent co-owner support needs a versioned extension, not an unrelated second authorization system or a global change to temporary-room ownership.
- **Snapshots:** serialize a consistent project revision: all source/binary assets, saved PDF with its source-revision identity, project compile settings, research cells/saved outputs and authorship history. Flush pending local edits through existing save/recovery before capture. Exclude temporary TeX outputs, caches, tokens, encryption/owner keys, passcodes, device paths and device/agent execution permissions. A stale PDF stays explicitly stale. Missing/oversized history or unsupported state must be reported and preserved locally, never called a complete synchronized checkpoint. External snapshot metadata cannot enable agents, research execution, shell escape, package installation or change trusted local settings/authority.
- **ZIP/storage decision:** every checkpoint must be restorable as a complete ZIP compatible with current import/export, and direct GitHub download/open of that portable ZIP is requested. Compare deterministic full ZIP commits, compression, content-addressed objects/segments and Git LFS on actual workload and repository growth. Content hashing uses canonical persistent state (stable ordering and metadata), not ZIP timestamps, to suppress unchanged commits. Hashing still verifies bytes; it does not authenticate a peer. A segmented/object-only representation does not satisfy direct-download ZIP by itself: resolve how both requirements are met before accepting it. No paid LFS/storage enabled automatically. Ordinary Git files are limited to 100 MiB, and repository health includes commit frequency and growth; see [GitHub large-file guidance](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github). Reject over-budget uploads recoverably rather than silently truncating, chunking to evade resource limits or rewriting old history.
- **Automatic/manual sync:** default checkpoint interval five minutes, configurable and disableable while manual Push remains available. Only changed persistent state creates a commit. Run asynchronously with bounded buffers, backpressure and cancellation; reuse hashes of unchanged files with reliable revision invalidation. One eligible live participant normally coordinates; authorized manual publishers still work and the project may allow all editors to publish. Authority and coordinator responsibility are separate. A coordinator crash is handled by existing collaboration election logic, while revision-aware publication remains correct even with multiple coordinators.
- **Durable queue/final leave:** record pending immutable revision/base/hash and bounded snapshot references locally before networking, using the existing recovery store/invariants. Coalesce obsolete checkpoints only when their unique changes/conflict branches remain recoverable. Retry on open/reconnect with bounded exponential backoff, jitter and rate-limit/Retry-After handling; distinguish authentication, authorization, quota and transient failures. An explicit last-participant leave attempts a final checkpoint; browser close/crash may prevent upload, so shutdown is never the only save path. No sync runs while the app/helper is unavailable. Reopen resumes the queue without duplicate commits; quota failure preserves working source and reports pending state honestly.
- **Conflict correctness:** pin the common base and remote head, build a candidate from that base and publish only a non-forced fast-forward update. A concurrent head change requires reread/reconciliation; never reparent an old snapshot onto a newer head to bypass detection. GitHub documents non-forced reference updates in [Git references](https://docs.github.com/en/rest/git/refs#update-a-reference). Preserve base, both versions, hashes, revision IDs and informative timestamps; timestamps never decide authority or choose a winner. Publish immutable conflict data under an explicitly referenced conflict record/branch, atomically reachable where possible, and verify it remotely. An unreachable uploaded blob is not preserved history. Reuse `planMerge` and existing reconciliation UI; conflicts can wait for a later authorized participant. If upload fails, retain all versions locally and show pending, not remote-preserved. Distinguish synchronized, unsynchronized, syncing, offline, sign-in needed, access denied and remotely preserved unresolved conflict.
- **Discovery/external changes:** enumerate only compatible repositories accessible to the connected account/app, with pagination and conditional requests; no global public-code search. Validate the format marker/schema, repository binding and effective access. Dashboard discovery/open works on a new computer with every other peer offline, without entering URLs or importing ZIPs manually. Fetch before opening/publishing; replace an unchanged local snapshot transactionally, reconcile independent changes, and integrate live-session external updates through the existing OT/file reconciliation path. Treat all repository/ZIP/manifest/history data as bounded untrusted input. Never execute repository hooks, scripts or workflows; data repositories must not auto-run GitHub Actions on snapshot commits. Preserve incompatible external state for review without overwriting local work.
- **History/agents:** GitHub is long-term history; expose a configurable recent-checkpoint list with dates and bounded local cache. Restore by creating a new revision, never deleting/rewriting history. Evicting local cache must not remove pending work, conflict bases or remote history. Extend the existing project-scoped agent interface with paginated checkpoint listing, bounded historical reads/diffs/search and suggestions to restore files, sections or a project. No token/repository-wide arbitrary API tool. Existing approval, copy permission and per-call revocation checks apply to historical content too. Agents cannot push, restore independently, delete, transfer or change permissions. Authorship travels with snapshots; no separate AI commits or claim of cryptographic authorship proof.
- **Removal/transfers/deletion:** distinguish remove local only, disconnect but keep local, delete remote but keep local, and delete remote plus this local copy. Explicit confirmed administration is required for shared remote deletion, with an offered portable local ZIP. Never delete another participant's authorized copy. Journal P2P/GitHub permission changes and ownership transfers separately with retry/readback; retain the last verified state and report partial success, since these services cannot change atomically. Revocation cannot recall copies already downloaded. Invalidate queue generations on disconnect/delete, bind to immutable repository ID, and prohibit automatic creation except the explicit provisioning flow. A missing repository may mean lost access: never interpret a 404 alone as authorization to delete local data or recreate a repository. Account for offline clients that missed deletion; they must stop on failed identity/access checks.
- **Full Settings redesign:** inventory and consolidate the whole existing dialog: general, editor, compilation, TeX packages, storage/recovery, collaboration, GitHub, agents, research, security and advanced. Label scope as application, device, project or shared policy; maintain keyboard/accessibility behavior and search where practical. Include account connect/disconnect, sync on/off/interval/final leave/manual action, history/cache limits, usage/status and repository operations. Version and migrate preferences transactionally with readback/rollback; preserve compiler selections, collaboration and agent permissions. Do not sync device credentials/execution grants as project preferences. Show a concrete design before implementing new screens under section 8.
- **Rust candidate RC-07:** GitHub snapshot validation/hash/ZIP, sync state transitions and queue decisions extend section 10.2 where measurement or actual native/browser reuse justifies them. Use existing ZIP/recovery/P2P/agent helpers first. TS/JS retains UI/browser adapters; native credential/network/storage adapters stay at trusted boundaries. Budget JS↔Wasm copies and startup; no new TeX engine, collaboration protocol, recovery engine or agent authorization system. RC-07 has no separate weight: any accepted work is within the GH row it implements.

#### Milestones

| ID / weight | Prerequisites, relevant paths and implementation | User-visible pass/fail scenario and recovery |
|---|---|---|
| GH-01 / 12 | Common setup; inspect existing native messaging/installer, `agent/`, Settings and GitHub public-client docs. Select authentication, protected credential storage and personal/org permission mapping; implement consent, connect/disconnect and idempotent private provisioning. Inventory actual API permissions for create/install/discover/invite/transfer/delete before promising automation. | Connect, create one private project, restart, refresh expired credentials and recover an interrupted create without duplicates. Denied consent/auth leaves local project intact. No confidential shipped secret, plaintext token storage or unrelated-repository access. If the chosen flow cannot provision/refresh safely, repair or ask about the concrete supported alternative before GH-02. |
| GH-02 / 16 | GH-01; `project-store.js`, `project-zip.mjs`, `zip-worker.mjs`, `history.mjs`, compile/research settings/outputs. Implement versioned complete snapshots, canonical digest, selected storage representation and verified manual Push/restore. Build against a pinned parent revision. | Round trip all persistent fields including binary assets/PDF/history on a second disposable profile; unchanged state causes no commit. Verify remote commit/tree and content hashes before saying synchronized. Interrupt upload/serialization and exceed format/file/history limits: preserve the last valid source/base, report failure and clean only unreachable task uploads if safe. No silent omissions. |
| GH-03 / 12 | GH-02; existing recovery/checkpoint store, active P2P coordinator and lifecycle hooks. Add durable queue, five-minute default/configuration, manual publisher rules, eligible coordinator handover, bounded retries, cancellation and final-leave attempt. | Edit during sync; crash before/after remote update; lose network/auth; switch coordinator; close the last browser. Reopen retries exactly recoverable revisions without duplicates or overwrite, retaining offline editing. Repair queue/state on failed checks; never rely on shutdown callbacks or discard unique pending revisions. |
| GH-04 / 8 | GH-02; dashboard/project store and active P2P room identity. Add compatible-repository discovery, immutable binding, permission recheck and safe open/new-local-copy linking. GH-06 gates applying divergent remote state. | New computer/account session discovers an invited project and opens it while creator/all peers are offline; renaming/transferring the repo creates no duplicate. Unknown schema, UUID collision or revoked access cannot replace local work. Leave incompatible projects inspectable/recoverable and deny unsafe linkage. |
| GH-05 / 14 | GH-01/02/04; `p2p-membership.mjs`, `p2p-identity.mjs`, `lan-grants.mjs`, `agent.mjs` and native request guards. Implement the chosen co-owner/capability mapping, invitation/acceptance and journaled dual-system revocation. Keep session-only guests possible. | Two authorized co-owners manage participants within their real capabilities; copy-restricted guests have no repo access; malicious manifests cannot promote owners or agents. Partial GitHub/P2P revocation is visibly incomplete and retryable; forged/stale grants and lost access deny privileged operations. Never share an owner's credentials to work around missing permissions. |
| GH-06 / 16 | GH-02/03/04/05; `p2p-reconcile.mjs`, live OT/file APIs and existing conflict UI. Implement competing-push protection, durable remotely referenced conflict records, external-change import and deferred reconciliation. Basic GH-02 divergence must refuse overwrite until this exists. | Two accounts edit offline and push simultaneously, including edit/delete/binary conflicts; both and common base remain recoverable. A later participant on another computer finds and resolves the conflict without the original participant. Crash before/after conflict publication and inject malformed external changes; retain originals, stop application of unsafe data and never force-push/reparent to bypass conflict checks. |
| GH-07 / 10 | GH-04/05/06 and existing AG approval/history; `history-ui.mjs`, `history.mjs`, `agent.mjs`, `agent/src/mcp.rs`, suggestions. Select checkpoint-count and cache-byte defaults, add recent history/new-revision restore and narrow historical agent tools. | Recover a removed equation/file and propose a whole-version restore; no source changes before approval. Revoked/cross-project history reads, token requests and agent push/admin actions are refused. Cache eviction keeps pending work/conflict bases; older checkpoints remain remote. Failed restore leaves current source/revision intact. |
| GH-08 / 10 | GH-03/05/06; queue bindings, permission journal, project dashboard and native GitHub request guards. Add ownership-transfer recovery and the four local/disconnect/remote/both removal operations with confirmation and optional ZIP. | Interrupt either half of transfer/removal, then retry; explicitly delete a disposable shared repo, reopen stale/offline clients and confirm it is not recreated. Other accounts' local copies and unrelated repos remain intact. Missing access/404 is not deletion proof; preserve local state, report incomplete operations and stop invalidated queues. |
| GH-09 / 12 | GH-01…GH-08 define the required controls; existing Settings dialog, `this-computer.mjs`, project compile/settings stores and agent/research controls. Inventory, present design, then consolidate the entire dialog with scoped controls, bounded settings and versioned preference migration. | Upgrade a synthetic profile with non-default compiler/editor/collaboration/agent/research settings; every value and permission survives. Verify scoped changes affect only intended recipients, search/navigation and keyboard access. Corrupt/interrupted migration rolls back; unknown synced settings cannot enable local privileges. No partial GitHub-only panel counts as this redesign. |
| GH-10 / 8 | GH-01…GH-09 integrated; extend existing offline/LAN/P2P/agent browser/native harnesses, synthetic fixtures and package checks. Run the cross-feature, multi-account/two-device and performance/security matrix below; deliver source/docs/tests under existing completion rules. | Full solo and collaborative workflows pass with actual GitHub, network failures and malicious inputs. Record measured budgets and unresolved platform/service limits honestly; no skipped/mock-only acceptance. A failure repairs/reopens its owning row; retain required failure evidence and local rollback, with no release/deploy authorization. |

#### Budgets, safety and data integrity

For each milestone, define representative small projects, many-file projects, large figures/datasets near existing supported bounds and a 100+ page PDF, then check candidate and previous version on the same machine/inputs after implementation. Measure cold/warm snapshot/hash/ZIP time, sync duration and bytes, rate-limit behavior, repository growth over repeated five-minute changed/unchanged checkpoints, peak browser process-tree/native RSS, cache/queue bytes, keystroke responsiveness and cold/warm compile/PDF latency. Budgets must be numerical and labeled measured or provisional before acceptance; none were measured in this planning turn. Keep unchanged-project network/commit work bounded and queue/cache storage explicitly capped. A storage strategy exceeding repository/provider budgets blocks adoption; do not silently enable paid storage or weaken portable ZIP/recovery guarantees. Rust decisions follow section 10.2.

Exercise outages, restart, expired/revoked auth, API throttling/quota, interrupted writes/uploads/refresh, simultaneous manual/automatic pushes, coordinator/final-participant departure, external edits, account switching and repository rename/transfer/delete. Security cases include archive bombs/traversal/symlinks/path collisions, oversized/invalid manifests, forged authority/history, token exfiltration via redirects/logs/agent tools, arbitrary native proxy calls, revoked collaborators and untrusted snapshots trying to execute code or change local permissions. Disable automatic code execution in project repositories and qualify offline/LAN/P2P/AI regressions on the packaged candidate. Private storage is not end-to-end encryption and GitHub is not guaranteed permanent storage; expose limits and keep usable local recovery.

Data integrity: stage remote opens/restores/settings migrations on recoverable copies, validate/read back, then transactionally apply through existing project/OT APIs. Preserve original user inputs; no synthetic markers, secrets or private documents in public fixtures/logs. Stop on secret exposure and follow the user's rotation/publication rules. Before source push or packaging, scan intended diff/history and shipped output as instructed; verify remote commit/tree before deleting unique source/tests. Revert only task-owned changes via the saved Git revision/copy, never reset unrelated work. Clean generated outputs/profiles/targets after concise evidence is recorded; retain only unfinished/checkpoint-required artifacts. Real-account testing is limited to what section 6 approves; no new listener, paid usage, release or deployment.

**GitHub documentation used:** [user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app), [refresh](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens) (device-flow tokens need no client secret), [repository creation](https://docs.github.com/en/rest/repos/repos#create-a-repository-for-the-authenticated-user). App registration, installation and invitation consent stay with the user.

### 10.9 Desktop: open original `.tex` files and save to a folder (DESKTOP-01, merged 11 December 2026)

**Request and scope (user, 11 Dec).** Opening or running a `.tex` from Finder or VS Code uses LaTeX Local in Chrome, and Chrome edits update the original file. New projects choose their destination first: a folder on this Mac, or a private GitHub repository with no local `.tex` copy. The browser recovery store is still used so no edit is lost; a pending GitHub save is never labelled published. No native filesystem server, no VS Code extension, no new dependency: the browser's File System Access API with persistent directory handles (IndexedDB), a tiny Swift AppKit launcher (MIT, `runtime/chrome-extension/desktop/`) and the existing LaTeX Workshop recipe in VS Code (a new default recipe using `%DOC_EXT%`; old recipes and PDF settings kept; auto-build off to avoid reopen loops). The native helper, compilers, upstream CE+ bundles and the sharing/GitHub backends are unchanged.

**Design facts.**
- `runtime/chrome-extension/local-disk-core.mjs`: selected-folder-only path checks; supported-file scan (1,000 files, 64 MB, depth 16; dotfiles, keys, configs, build output excluded); BOM/CRLF preservation; SHA-256 guards; staged writes with a pre-close outside-change check and readback; copy-and-verify before removing a renamed source (case-only rename safe on case-insensitive APFS).
- `runtime/chrome-extension/local-disk.mjs`: persistent handles; per-project browser locks; wrappers around the project-store save/add/change that keep browser recovery before any disk write; repeated open refreshes changed disk files only after checking recovery conflicts; a conflict keeps the browser text and refuses the save; the opening path is a hint, never a permission grant; creation refuses a folder with existing files.
- Hooks: `project-store.js`, `project-workspace.js`, `native-workspace.mjs`; packaged by `package.mjs`. New projects default to the dark theme.
- Installer `desktop/install.mjs`: captures the prior `.tex` handler first (here `com.microsoft.VSCode`; `tex` is a dynamic UTI), writes its state file first, rolls back automatically on failure; `--restore` undoes it, `--restore-default` acts only if LaTeX Local is still the handler. Only its read-only modes have been run; install and restore have never been executed.

**Checks.** Unit: `test/local-disk.test.mjs` (16 tests after the review fixes). Real browser: `test/browser/local-disk.browser.mjs` passes on a synthetic folder with the real macOS picker and Chrome's write prompt (Chrome edit reaches `main.tex` in about 230 ms; an outside edit is never overwritten and the browser edit stays in recovery; reopen refuses with the conflict warning; a new project asks for its folder and writes `main.tex`). Not run: GitHub first-save live check (no real repository used), install into the user's Chrome, the launcher/default installer, Finder association and the VS Code recipe on a synthetic file. Chrome's extension loading and folder grant stay explicit user actions.

**Safety.** Disk writes only to folders the user selected; no credentials or tokens in the opening URL (a local path only); never edit Chrome's Secure Preferences; the extension ID `oekjjadnainlmdbgbdjokegaikafafke` and data are kept.


### 10.10 LaTeX ↔ Data File Viewer reuse agreement (19 November 2026)

Implement overlapping behaviour once, in its owner. LaTeX owns compile, preview, collaboration and SyncTeX (`runtime/browser-recovery/synctex-parser.mjs`; no second parser in DFV). DFV owns PDF editing, formula layout, export and redaction. Each product keeps its own working renderer and draft store and reuses the other's recovery and stale-result test cases. Fix reusable defects at the owner. No shared package until a second real caller needs it. The full earlier mapping table is in the archived plan.

**Marked for DFV reuse — `[DFV]` (user, 25 November 2026: "so that it would be completed faster, especially the PDF editing part").** Items tagged `[DFV]` in this plan feed named DFV items in `Kod/Projects/PDF_VIEWER_RESEARCH.md`. This mapping comes from reading the code, not from running it: each reuse is confirmed when the DFV item is built. DFV's Rust engine does not take LaTeX's JS code as is. It reuses the logic, test cases and fixtures, and ports code only where a DFV item needs it.

| LaTeX item (status) | What DFV reuses | DFV item it speeds up | When |
|---|---|---|---|
| S6-01, S6-02 word/math PDF→source mapping (done): `runtime/synctex-selection/`, `runtime/browser-recovery/synctex-parser.mjs` | Locate the exact source span of a clicked PDF word or formula (inline, display, `align`, equation number); ligature and NFC normalisation. 26 Nov 2026: offline `backward()` (`project-compile.mjs`) now resolves the clicked line box, then the glue/kern after the word (pdfTeX tags it with the word's line); box-closing fill/cell glue, struts and lagging `x` records no longer win. Two synthetic pdfTeX documents (one- and two-column, `\input`, list, tabular, footnote, figure): word clicks on the correct line 70.8% → 100% and 99.1%; residual misses are SyncTeX-inherent (`\maketitle` text, a line opening with `\textbf`). Installed instances pick it up on re-provisioning | **A4** replace an existing pdfTeX formula (find the formula run and its source); **A8** source-aware paragraph editing | Now |
| S6-01 fixtures (done): `test/synctex-selection.test.mjs` (wrapped lines, ligatures, Türkçe, math) | Test cases for ligature/Unicode text matching | **A7** search index (ligatures, Turkish folding); **A1** refill checks | Now |
| S1-08 bundled offline pdfTeX compiler, plus Stage 1 in-app packages (done) | Generate synthetic pdfTeX PDFs from committed `.tex` without a TeX Live install, including extra packages | **A1**, **A4**, **A8** pdfTeX fixtures (today from the dev-only `~/texlive-dfv` install) | Now |
| S3-08, S3-09 math-check parser and corpus (done): `runtime/math-check/mathcheck.py` | The list of unsupported or ambiguous notation and the 23 true / 15 wrong identity corpus, as test inputs only (rendering stays in `dfv-math`) | **A2** formula refusals by name; **A3** typed-formula smoke set | Now |
| S3-12 inert outputs (done): `runtime/research/outputs.mjs` `latexText` | LaTeX escaping and table generation | **B5** Copy as LaTeX (already designed from it) | Now |
| S1-06 recovery invariants (done): `project-store.js`, `recovery-core.js`, `session-checkpoint.js` and their stale/malformed/interrupted tests | Owner/generation checks and refusing uncertain writes | **A9** cleanup of dead-owner recovery entries; DFV `viewerDraftRecovery.js` | Now |
| SIZE-02 (b) release of old PDF pages and worker buffers (done) | The visible-window page release and the before/after memory protocol | DFV PDF viewer memory (`viewer.js` render queue); **C3** size measurement | Available now to DFV D2 |
| SU-05, SU-11 explicit both-versions merge (built 10 Dec) | The reconciliation screen and merge plan (`p2p-reconcile.mjs`) | DFV source-draft conflicts (`src/sourceDrafts.ts`) | Optional for DFV |

## 11. Internal release checkpoints (schema-3 `docs/phase-status.json`)

R0–R7 are internal checkpoints kept for the validator and evidence paths: Stage 1 = R0–R2 (passed), Stage 2 = R3–R5, Stage 3 = R6–R7. Stage 4 work is covered by `RELEASE-CHECK`. Never mark a skipped or mock-only check passed.

### Phase R0 — Stage 1 offline foundation

CEX-EDIT-01/CEX-COMPILE-01: native offline workspace opens, edits and compiles without system TeX, helper or network. Passed.

### Phase R1 — Stage 1 local project integrity

CEX-EDIT-01: exact files/preferences/PDF/export, atomic writes, explicit recoverable conflicts. Passed.

### Phase R2 — Stage 1 offline publication checks

CEX-FINAL-01: complete offline UI/autocompile/PDF/recovery coverage and installable artifact with security/licence/provenance checks. Passed.

### Phase R3 — Stage 2 LAN collaboration

CEX-LAN-01: authenticated encrypted join, native text/undo/carets/project transfer and safe disconnect/rejoin, on two physical Macs.

### Phase R4 — Stage 2 owner permissions and LAN publication

CEX-LAN-PERM-01/CEX-LAN-FINAL-01: enforced owner grants, session-only restricted peers, explicit copies, LAN package and two-device checks.

### Phase R5 — Stage 2 shared compilation and optional local tools

LAN-COMPILE-01 plus RESEARCH-RUNTIME-01/MATH-CHECK-01/DOCEXEC-01/ANALYSIS-01: opted-in participant TeX jobs and optional Python/R/Jupyter tools; absent tools preserve the offline baseline; host needs no TeX.

### Phase R6 — Stage 3 internet rooms and signed ownership

P2P-ROOM-01/P2P-OWNER-01 (P2P-T01–T04, SU-01/02/06/08): link join across networks without an application server, verified snapshot, encrypted convergence, connection fallback and owner-signed membership.

### Phase R7 — Stage 3 coordinator handover and internet publication

P2P-HANDOVER-01/P2P-FINAL-01 (P2P-T05–T08, SU-04/05/07/09–12): loss-free handover, fork reconciliation, offline copies, hostile-peer canary, network matrix and packaged two-network checks.

<!-- gate-index:start -->
| Rank | Category | Gate | Phase | Acceptance |
|---|---|---|---|---|
| 1 | foundation | `R0-FEASIBILITY` | R0 | Native editing-only startup works on the declared browser/assets; missing tools do not block editing; actual provenance/license gaps stated. |
| 2 | local | `R0-LOCAL` | R0 | Create/import/edit/save/reload/local autocompile/current-PDF/export works without a separate system TeX installation, native registration or remote requests. |
| 3 | integrity | `R1-MIRROR` | R1 | Exact Unicode/binary/PDF/preferences and original data survive stale/duplicate/malformed/interrupted operations with atomic refusal/recovery. |
| 4 | collaboration | `R2-LIVE` | R2 | Stage1 native offline editor/file/PDF/preferences/light-dark/keyboard workflow and actual installable package pass; no LAN, native-helper registration or separate system-TeX prerequisite. |
| 5 | recovery | `R2-RECOVERY` | R2 | Stage1 offline autocompile/manual/stop/errors, current generated PDF/navigation, crash/quota/interrupted-write/reopen/export and exact-source/security/license/package/device checks pass, with limits declared. |
| 6 | permissions | `R3-OFFLINE` | R3 | Stage2 authenticated encrypted LAN sharing/join/native convergence, exact transfers and host-loss/rejoin/revocation checks pass. |
| 7 | package | `R4-REVIEW` | R4 | Stage2 owner grants enforced; restricted peers remain session-only, permitted copies explicit, and LAN helper/package/two-device checks pass. |
| 8 | compute | `R5-PROJECT` | R5 | Optional participant TeX jobs and installed Python/R/Jupyter workflows pass on declared environments; absent/disabled tools preserve offline baseline, math limits explicit, no automatic code execution, safe permissions/results, host needs no TeX. |
| 9 | rooms | `R6-SERVER` | R6 | Gate ID retained for validator compatibility; no server. Link join across different networks, verified snapshot, encrypted native convergence and owner-signed membership/transfer/backup/revocation pass; room key and passcode never leave peers in clear. |
| 10 | handover | `R7-POOL` | R7 | Gate ID retained for validator compatibility; no worker pool. Coordinator loss and fork reunion lose or duplicate no edits with explicit reconciliation; packaged two-network device, security and licence checks pass. |
| 11 | release | `RELEASE-CHECK` | R0, R1, R2, R3, R4, R5, R6, R7 | Exact tested artifacts/source and recoverable rollback; applicable regressions, security/license review and honest unresolved limits; no skipped required checks. |
<!-- gate-index:end -->

## 12. Current checkpoint

- **Timestamp:** 2026-12-11T23:05+01:00 (Europe/Madrid), Claude.
- **Repository:** `~/overleaf-agent`, branch `work/agents-20261201`, pushed; HEAD is the commit that carries this checkpoint (see `git log -1`). No uncommitted changes; no feature worktrees open.
- **Processes and artifacts:** staging containers `latex-google-local-app-1`, `-mongo-1`, `-redis-1` (127.0.0.1:8081) and the demo `sharelatex` (8080, never for tests) are running under Colima. No test processes. Package for both Macs: `~/Downloads/LaTeX_Local_20261211_v3` (built from `380b25b`; contains `Install LaTeX Local.command`, secret scan clean); v1/v2 deleted. About 11 small projects of deleted synthetic accounts remain on staging (left in place by decision).
- **Verification state:** section 4. Credits unchanged: 645.85 / 786 = 82.2% (11 December runs were loopback/staging, not the physical checks the ledger requires).
- **Next action:** two-Mac cable round (section 9.1) with the v3 package: on each Mac double-click `Install LaTeX Local.command`, then Load unpacked. Expected: share link uses the 169.254.x.x cable address when the host's Wi-Fi is off. Then the desktop `.tex` default setup after the user has loaded v3 in Chrome.
