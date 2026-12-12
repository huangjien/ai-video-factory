# Architecture

The design source is `docs/ai-video-agent-development-plan-v0.2.md`; the
traceable task plan is `docs/ai-video-agent-design-and-tasks-v0.2.md`;
the v0.1 codebase mapping lives in `docs/architecture-v01-map.md`.


## Principles (plan §29)

1. **Scene is the minimal editable unit** — scenes render to their own MP4
   cache (`scenes/`, `scenes-draft/`), keyed by fragment content hash;
   editing scene-007 re-renders only scene-007.
2. **Third-party skills never reach the core data model** — `@video/motion`'s
   `IartSkillAdapter` is the only reader of `.agents/skills/`; skill
   formats never leak into VDSL.
3. **Remotion is the renderer, not the planner** — agents produce
   structured specs; Remotion rasterizes.
4. **Human approval is workflow state** — `checkpoints/<stage>.yaml` with
   status approved/rejected/invalidated; preview is gated on an approved
   storyboard; final is gated on QA + review approval.
5. **AI generates · Human decides · Code renders · Git remembers**
   (plan §65) — the two human-edit files (`article.md` and
   `audio-config.yaml`) are the only files a user must hand-edit.
   Image generation follows the same pattern: `brand.yaml`
   (workspace-root) is a checked-in human-decision file the
   orchestrator respects; the actual generation runs deterministically
   off the resolved config.
6. **Image providers are HTTP APIs** — scene images come from a hosted
   provider (`minimax`, `openai`, `gemini`), each selected with
   `--image-provider` and authenticated by its own env var. `mock`
   gives deterministic placeholders; `none` skips image generation.

## Entry points

The [CLI command registry](../packages/cli/src/minimal-api.ts) defines the
supported production entry points. The [workflow](../packages/workflow/src)
and [make pipeline](../packages/make/src) implement stage order and guards.

## Packages (plan §32 aliases in parentheses; v0.5.2 additions marked)

How the packages fit together — decide, then generate, then render,
then check:

```mermaid
flowchart TD
    cli["@video/cli — all verbs · stage guards"]
    wf["@video/workflow — 10-state machine<br/>checkpoints · scene versions · run records"]

    subgraph decideG["1 · decide — LLM agents write structured specs"]
        agentPkgs["@video/agent-storyboard · research · script ·<br/>review · youtube (per-role provider routing)"]
        motionPkg["@video/motion — motion heuristics · planSceneMotion"]
    end

    vdsl["@video/vdsl — zod validation + deterministic compiler<br/>→ vdsl.yaml + RenderPlan"]

    subgraph assetsG["2 · generate — narration + visuals"]
        mediaGenPkg["@video/media-generators — images<br/>(mock · minimax · openai · gemini · none)"]
        audioPkgs["@video/tts · audio-assets · audio-mix<br/>(voice · BGM · SFX · ducking mix)"]
        mediaPkg["@video/media — CJK captions · ffprobe · duration sync"]
    end

    subgraph renderG["3 · render"]
        themePkg["@video/theme — the 9 style.theme palettes<br/>+ the default + resolveTheme()"]
        componentsPkg["@video/video-components — scene components<br/>+ captions/watermark/intro chrome"]
        rendererPkg["@video/video-renderer (Remotion) —<br/>per-scene MP4 cache → concatScenes"]
    end

    qaPkg["@video/qa — render report · contact sheet · export gate"]

    cli --> wf
    wf --> agentPkgs
    agentPkgs --> vdsl
    motionPkg --> vdsl
    vdsl --> renderG
    themePkg --> componentsPkg
    assetsG --> renderG
    rendererPkg --> qaPkg
```

For package APIs and dependency boundaries, see the [package manifests
and entry points](../packages). The [component registry](../packages/video-components/src)
and [VDSL schema](../packages/vdsl/src) define valid renderer and component
combinations.

## Rendering constraints

Keep Remotion's persistent webpack cache disabled at the bundler API. The
renderer owns a shared bundle cache with a lifecycle suited to production.

## Demos (plan §35)

| Demo | Example | Exercises |
|---|---|---|
| MCP Explainer (45 s) | `examples/mcp-explainer` | full pipeline, illustrated scenes, canvas, QA, final gate |
| AI Concept (60 s) | `examples/ai-concept` | hand-drawn canvas, beat-sync (100 BPM grid) |
| DevOps Architecture (90 s) | `examples/devops-architecture` | illustrated scenes, cut/fade transitions |
