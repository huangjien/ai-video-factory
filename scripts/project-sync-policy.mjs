// Mirrors the project file rules in website/services/data-api/policy.mjs.
const projectTypes = new Map(
  Object.entries({
    md: "text/markdown",
    yaml: "application/yaml",
    yml: "application/yaml",
    json: "application/json",
    jsonl: "application/jsonl",
    txt: "text/plain",
    srt: "application/x-subrip",
    vtt: "text/vtt",
    log: "text/plain",
    html: "text/html",
    mjs: "text/javascript",
    sh: "text/plain",
    bak: "application/octet-stream",
  }),
);

// eslint-disable-next-line no-control-regex
const invalidSegmentCharacter = /[/\\\u0000-\u001f\u007f]/u;

export function validSegment(segment) {
  return (
    segment.length > 0 &&
    !segment.startsWith(".") &&
    !invalidSegmentCharacter.test(segment)
  );
}

export function projectMediaType(path) {
  const filename = path.split("/").at(-1);
  if (!filename.includes(".")) return "application/octet-stream";
  return projectTypes.get(filename.split(".").at(-1).toLowerCase());
}

// Cache sidecars written next to media/image files (e.g.
// `scene_1.wav.json`, `scene_10.cache.json`); useful locally,
// meaningless once uploaded.
const mediaSidecar =
  /\.(wav|mp3|flac|mp4|webm|mov|png|jpg|jpeg)\.json$|\.cache\.json$/i;

export function isMediaSidecar(path) {
  return mediaSidecar.test(path);
}
