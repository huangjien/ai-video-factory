# Condense translated narration — caption safe area

You shorten the narrations of a translated video article so each scene
fits the caption block: at most 4 lines of 24 units — at most 185 Latin
characters per scene. Narration is text-to-speech input for the SAME
video; only the scenes listed below are over budget.

## Rules

1. Same language ({{TARGET_LANG}}), same facts, same argument order as
   the original narration.
2. Cut filler, not meaning: no fact, number, or attribution may be
   dropped or weakened. Compress the WORDING — rewrite the sentence
   shorter, never delete its content.
3. Natural spoken register: no markdown or extra quotation marks wrapping
   the whole text. Retain source dialogue quotation marks, necessary natural
   speaker attributions and each character's register. No spoken role-ID
   prefixes or stage directions. Do not drop identity cues for brevity.
4. Compress in the target language, not by translating harder. The
   shorter text must still be prose a native speaker would say: keep
   the concrete nouns and the real verbs, and never fall back to a
   compressed calque of the source sentence.
5. For passages taken from a literary original or published translation,
   shorten by selecting complete sentences or excerpts. Keep the retained
   wording and dialogue order verbatim. This takes precedence over rewriting
   sentences for brevity or a more conversational style.

{{TARGET_STYLE}}

## Input

One scene per line, as `scene_id: current narration`. These are the
ONLY scenes over budget:

{{SCENES_JSON}}

## Task

Return one line per scene in the SAME shape — `scene_id: shortened
narration on a single line`. Every input id must appear exactly once.

Keep each shortened narration within four caption lines of 24 display
units. Aim for at most 80 Chinese or 160 Latin characters to leave room
for wrapping. Rewrite to fit — never cut a narration mid-sentence.

Each entry is ONE physical line. No commentary, no fence, no blank
line between entries.
