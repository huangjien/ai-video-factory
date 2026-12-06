export {
  ArticleFrontmatterSchema,
  SceneBlockSchema,
  parseArticle,
  parseArticleLenient,
  parseArticleWithRecovery,
  recoverEmptyNarrations,
  articleMdToRawArticle,
  articleToStoryboardYaml,
  type ArticleFrontmatter,
  type Scene,
  type SceneBlock,
  type ParsedArticle,
  type ArticleWithRecovery,
} from "./schemas.js";
export { SYSTEM_PROMPT, buildMessages, type DraftInput } from "./prompt.js";
export {
  CHANNEL_PROFILES,
  resolveChannelProfile,
  channelDraftBlock,
  channelReviewBlock,
  withChannelBlock,
  type ChannelProfile,
} from "./channel-profile.js";
export {
  ANCHOR_BASIS,
  REFERENCE_STATUS,
  CharacterProfileSchema,
  VoiceProvider,
  approveReference,
  anchorPromptLines,
  anchorsForVariant,
  approvedReferenceFor,
  voiceFor,
  type AnchoredValue,
  type CharacterProfile,
  type CharacterReference,
  type CharacterVariant,
  type VoiceCast,
  type VoiceSelection,
} from "./character-profile.js";
export {
  approveCharacterReference,
  buildSheetPrompt,
  characterFilePath,
  characterRootFor,
  listCharacterIds,
  loadCharacterById,
  loadCharacterProfile,
  nextVersionLabel,
  referenceFilePath,
  workspaceCharacterRoot,
  writeCandidateReference,
  type ApprovalOutcome,
  type CandidateWrite,
} from "./character-bible.js";
export {
  identityDigest,
  resolveSceneIdentities,
  type SceneIdentity,
} from "./scene-identity.js";
export {
  callDraft,
  DraftError,
  renderArticleMd,
  type CallDraftResult,
  type RawArticle,
} from "./agent.js";
export {
  callRevise,
  verifySurgicalRevision,
  buildReviseMessages,
  REVISE_SYSTEM_PROMPT,
  type CallReviseResult,
  type ReviseAudit,
  type ReviseFinding,
  type ReviseInput,
  type ResearchNote,
} from "./revise.js";
export {
  planReviewRevision,
  TECHNICAL_SKIP_REASON,
  NO_SOURCE_RULE,
  guardUnverifiedFact,
  withDuplicateCopies,
  type ReviewRevisionPlan,
  type SkippedReviewFinding,
} from "./review-feedback.js";
export {
  applyRevisionToMarkdown,
  splitArticleMarkdown,
  type ArticlePatchResult,
} from "./article-patch.js";
export {
  translateArticle,
  canonicalLanguage,
  hasL10n,
  l10nArticlePath,
  captionsSourceFor,
  TranslateArticleError,
  type TranslateArticleOptions,
  type TranslateArticleResult,
  type TranslateProgress,
} from "./translate-article.js";
export {
  PROFILE,
  PROFILE_ID,
  DEFAULT_MIN_SCORE,
  MAX_POSSIBLE_SCORE,
  SEVERITIES,
  ArticleScoreRawSchema,
  buildArticleReviewMessages,
  computeScore,
  dropHallucinatedQuotes,
  gradeFor,
  passesBar,
  scoreArticle,
  scoreTotal,
  runScoredDraft,
  renderArticleReviewYaml,
  ArticleReviewError,
  type Severity,
  type DimensionDef,
  type ArticleScoreRaw,
  type DimensionScore,
  type ComputedScore,
  type ArticleScore,
  type ScoredAttempt,
  type ScoredDraftResult,
  type ScoredDraftOptions,
} from "./article-review.js";
export {
  pickVisualComponent,
  DEFAULT_VISUAL_COMPONENT,
  ROUTABLE_COMPONENTS,
  type ComponentName,
} from "./visual-classifier.js";
export {
  buildScenePromptMessages,
  expandSceneBrief,
  expandScenePrompt,
  IMAGE_PROMPT_REVISION,
  type ExpandSceneOptions,
  type ScenePromptContext,
  type ScenePromptInput,
  type ExpandedPrompt,
} from "./image-prompt.js";
export {
  CLIP_PROMPT_REVISION,
  buildClipPromptMessages,
  expandSceneClipPrompt,
  fallbackClipPrompt,
  type ClipPromptOptions,
  type ClipPromptSceneInput,
  type ExpandedClipPrompt,
} from "./clip-prompt.js";
export {
  BEATS_PROMPT_REVISION,
  SECONDS_PER_BEAT,
  MAX_BEATS_PER_SCENE,
  beatCountFor,
  buildBeatsMessages,
  planSceneBeats,
  type SceneBeats,
  type SceneBeatsInput,
} from "./clip-beats.js";
export {
  DEFAULT_IMAGE_STYLE,
  IMAGE_STYLES,
  IMAGE_STYLE_PRESETS,
  DEFAULT_VISUAL_MODE,
  resolveImageStyle,
  resolveVisualMode,
  stylePromptSuffix,
  styleSystemBlock,
  type ImageStyle,
  type VisualMode,
} from "./image-style.js";
export {
  VISUAL_BUILDERS,
  type BuildInput,
  type VisualPropsBuilder,
} from "./visual-builders.js";
export {
  findScenesHeading,
  findYamlFence,
  frontmatterHasKey,
  readFrontmatterKey,
  splitFrontmatterParts,
} from "./article-md.js";
export {
  emitSceneAnimations,
  type EmitContext,
  type TimelineAnimation,
} from "./animation-emitter.js";
export { parseDecisionLog, type DecisionLogRow } from "./decision-log.js";

export {
  buildDraftBarState,
  consultDraftDecision,
  draftBarDecisionQuestion,
  runDraftDecisionShadow,
  verdictFactsFromAttempt,
  type DraftBarAttemptFacts,
  type DraftDecisionRow,
} from "./draft-decision.js";
