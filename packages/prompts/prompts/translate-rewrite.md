# Rewrite translated narration — native {{TARGET_LANG}}

Edit the draft in {{TARGET_LANG}} for a native audience. Narration will
be spoken aloud. When source lines are supplied, check each draft
against its original by ID before rewriting. Keep established names and
terms from the draft unless they contradict the source.

## Rules

1. Same meaning, facts, numbers, attribution, uncertainty, argument order
   and speaker voice. Change sentence structure freely while preserving
   content, humor, and the order in which a story reveals information.
   Retain natural speaker attributions and source dialogue quotation marks.
   Do not collapse distinct character registers or remove a necessary
   speaker cue for brevity. Keep performance directions out of spoken text;
   preserve the purpose of a pause without copying source-language timings.
2. Read each line aloud. Remove source-language syntax, stock transitions
   and unnecessary words. Do not add a hedge, a reaction, or a summary.
3. Budget: narration must fit four lines of 24 display units (a rough
   ceiling is 90 Chinese characters or 185 characters of Latin text).
   Compress wording. Section paragraphs and the hook have no caption limit.
4. If an item already sounds natural and matches the source, return it UNCHANGED.
5. Return wording taken from the original or a published translation
   UNCHANGED. Keep literary names, period diction, and the speaker's
   individual voice. Apply the target-language guide to newly written prose.

{{TARGET_STYLE}}

## Input

One item per line, as `id: text`:

- `scene_N` — the spoken narration of a scene. It is burned into the
  frame as captions, so it must stay inside the budget above.
- `section_N` — one prose paragraph of the article. The reader sees it.
- `hook` — the opening line of the article.

{{SCENES_JSON}}

Original lines for meaning and voice (JSON by ID, reference only):
{{SOURCE_LINES}}

## Task

Return one line per item in the SAME shape — `id: rewritten text on a
single line`. Every input id must appear exactly once.

Each entry is ONE physical line. No commentary, no fence, no blank line
between entries.
