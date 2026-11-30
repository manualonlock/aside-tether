# M5: Session window (profile and model selection)

**Priority:** required · **Status:** ✅ done 2026-11-26

Design record moved from `docs/ROADMAP.md`.

## Goal

Replace the flat `{title, status, date}` session list with a **New session** sheet offering explicit profile and model choices, and session cards displaying each session's profile and model.

### Aside capabilities (checked 2026-11-26)

| Need | Source | Notes |
|---|---|---|
| Profile list | `aside host profiles --json` → `{profileId, label, connected}` | 3 profiles: Home, EPAM, nShift |
| Starting a session in a profile | `aside exec --profile <id>` | `session resume` keeps the session's existing profile |
| A session's profile | `session inspect --json` → `session.browserBinding.profileId` | Not included in `session list --json` |
| Starting with a model | `aside exec -m provider/model --effort … --speed fast` | Effort: `off`…`max`, or `ultrabrowse` |
| Default model | REPL `aside.settings.get('defaultModel')` | `modelCategories.deep` = high effort |
| Full model catalog | `~/.aside/u/0/cache/models.json` + `aside-catalog v2` | Undocumented local cache, read-only; fallback to `defaultModel` |
| Connected providers | `~/.aside/u/0/models.json` → `providers` | Only show models from connected providers |
| A session's model | `session inspect --json` → `session.model {provider, modelId, thinkingLevel, fastMode}` | |

### Shipped scope

- **5.1 Profile selection:** `agent.options` returns `{ profiles, defaultProfileId }` (cached 60 s); `agent.run` accepts `profileId?`; session summaries enriched with `profileId` (cached per `(id, updatedAt)`); profile picker in New session sheet and profile chips on session cards; stream follows the opened session's profile.
- **5.2 Model selection:** `agent.options` returns `{ models, defaultModel, categories }` from Aside's catalog filtered to connected providers; `agent.run` accepts validated `model`, `effort`, `speed`; grouped model dropdown, effort selector, fast toggle, and model chips on session cards.
- **5.3 Sessions sheet UX:** New session card, profile/status filters, enriched session cards, tapping a card opens conversation and switches stream to its anchor tab, server-side pagination (30 most recent + "load more").
