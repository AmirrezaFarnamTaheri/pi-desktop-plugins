# Skill corpus triage (round 3)

Recorded so the next pass does not re-extract 195 MB to rediscover what these archives
are. Conclusions only; method and evidence were in the delegation reports.

## 17 archives are 14 sources; 3 are byte-identical copies

`(13)`=`(1)`, `(14)`=`(2)`, `(15)`=`(3)` — 0.70 MB of pure repetition. **Size is not a
duplicate signal:** `(6)` and `(12)` are both 5.12 MB and are unrelated projects (MiniMax,
23 skills vs dotnet, 106). The 14 survivors are near-disjoint — 621 `SKILL.md`, 616
distinct bodies, 610 distinct names: 14 vendors, not variants of one repo.

| # | Source | Skills | Licence |
|---|---|---|---|
| S17 | Meng To (design/three.js/games) | 118 | MIT |
| (1) | Matt Pocock / aihero.dev — **already shipped** as `local.pi-matt-workflow` | 37 | MIT |
| (2) | Emil Kowalski / animations.dev | 12 | MIT |
| (3) | Vercel skills CLI | 1 | MIT |
| (4) | OpenAI Codex — **deprecated** | 44 | **none** |
| (5) | google/skills (GCP) | 143 | Apache-2.0 |
| (6) | MiniMax | 23 | MIT |
| (7) | Minimalist Entrepreneur | 10 | **none** |
| (8) | Hugging Face | 26 | Apache-2.0 |
| (9) | Rowboat | 12 | **none** |
| (10) | Remotion | 12 | **none** |
| (11) | David Ondrej | 57 | MIT |
| (12) | dotnet/skills | 106 | MIT |
| (16) | anthropics/skills | 20 | **none** |

## Publish candidates (7), best first

1. **(11) `effective-agent-skills`** (MIT, 293 lines) — the best document in the corpus: it
   states the quality bar the rest fail, and it is Pi-aware. Publish **beside**
   `skill-learning`, renamed to avoid the exact clash, not instead of it.
2. **(11) `git-worktree`** — nothing comparable in our set.
3. **(11) `goal-loop`** — loop discipline with a stopping rule.
4. **(11) `global-agent-guardrails`** — **denylist only**; its hook duplicates `pi.thinkrail`,
   and AGENTS.md forbids duplicate hooks.
5. **(2) `review-animations` + `STANDARDS.md`** — fills the motion-review gap in `ui-*`.
6. **(11) `folder-specific-claude-and-agents-md`** — project-context layering.
7. **(1) `writing-{fragments,shape,beats}`** — check against the shipped matt bundle first;
   it may already be there.

## Blocked by licence — do not import

`(4)` (deprecated), `(7)`, `(9)`, `(10)`, and **(16) anthropics/skills**, the highest-value
blocked item (canonical docx/pdf/pptx/xlsx, webapp-testing). None carry a LICENSE file in
the tree, whatever a README claims.

## Import notes

Strip their richer frontmatter (`metadata` 187, `license` 155,
`disable-model-invocation` 79, `allowed-tools` 2). Five meta-skills compete with
`skill-learning` (`skill-creator` ×2, `create-skill`, `effective-agent-skills`, `wizard`) —
pick one. Exact-name-different-content collisions: `prototype`, `teach`, `handoff`, `pdf`,
`skill-creator`. No prompt injection or exfiltration found — all 38 injection-regex hits
are defensive. Filler to avoid: `(12)`'s validator test fixtures shipped as skills, and
S17's ~40 single-style permutations of one web-design skill.

## Round 3 verdicts, in one line each

- **OpenHarness** → `pi.workspace-file-guard`: permission modes + credential tier shipped.
- **Antigravity cluster:** blocked twice over — CC BY-NC-SA *and* device-fingerprint
  spoofing, which AGENTS.md prohibits regardless of licence. The one survivor is the panel's
  Language-Server quota probe (PID → port → `GetUserStatus`), which inherits the GUI session
  and never reads a token file.
- **letta-code + langflow** → admission control for `cn.star.user-profile` (sentinel gate +
  character budgets). Not yet implemented.
- **Steel browser:** the service does not survive (Linux/Docker daemon, 94% binary blobs),
  but two page-side techniques absorb into `fast-browser` — CDP storage-state import/export
  (cookies *plus* localStorage/sessionStorage/IndexedDB, replacing the macOS/Python cookie
  script) and `defuddle`-based page→markdown.
