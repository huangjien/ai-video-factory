import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ImageBackground } from "./ImageBackground.js";

const SRC = "data:image/png;base64,iVBORw0KGgo=";

describe("ImageBackground Ken-Burns scale", () => {
  it("mid-scene the eased push-in sits at half the range (scale 1.06)", () => {
    const markup = renderToStaticMarkup(
      <ImageBackground
        kenBurnsScale={0.12}
        src={SRC}
        startFrame={0}
        frame={500}
        durationInFrames={1000}
      />,
    );
    expect(markup).toContain("scale(1.06");
  });

  it("end-frame reaches the full 0.12 push (scale 1.12)", () => {
    const markup = renderToStaticMarkup(
      <ImageBackground
        kenBurnsScale={0.12}
        src={SRC}
        startFrame={0}
        frame={1000}
        durationInFrames={1000}
      />,
    );
    expect(markup).toContain("scale(1.12");
  });

  it("defaults to the full image without zoom", () => {
    const markup = renderToStaticMarkup(
      <ImageBackground
        src={SRC}
        startFrame={0}
        frame={1000}
        durationInFrames={1000}
      />,
    );
    expect(markup).toContain("object-fit:contain");
    expect(markup).not.toContain("scale(1.");
  });

  it("travels as well as zooms — the end frame pans a real share of the frame", () => {
    // A zoom alone reads as "the picture got bigger", not as a camera
    // move. The old expression panned by `-k*60` px — 7 px at k=0.12
    // on a 1920 frame, which no viewer can see. The travel is now a
    // share of the frame, so 0.12 moves the picture ~3% of its width.
    const markup = renderToStaticMarkup(
      <ImageBackground
        kenBurnsScale={0.12}
        src={SRC}
        startFrame={0}
        frame={1000}
        durationInFrames={1000}
      />,
    );
    expect(markup).toContain("translate(-57.6px");
  });

  it("does not drift at all when the push is off", () => {
    // A still must hold the frame: the pan is proportional to the
    // push, so k=0 means no travel as well as no zoom.
    const markup = renderToStaticMarkup(
      <ImageBackground
        kenBurnsScale={0}
        src={SRC}
        startFrame={0}
        frame={1000}
        durationInFrames={1000}
      />,
    );
    expect(markup).not.toContain("translate(");
  });

  it("scales the travel with the frame, not with a fixed pixel count", () => {
    // The travel is a share of the frame, so a portrait render pans
    // proportionally too — a fixed pixel count would drift off-frame
    // on a narrow composition.
    const markup = renderToStaticMarkup(
      <ImageBackground
        kenBurnsScale={0.12}
        src={SRC}
        width={1080}
        height={1920}
        startFrame={0}
        frame={1000}
        durationInFrames={1000}
      />,
    );
    expect(markup).toContain("translate(-32.4px");
    expect(markup).toContain("-57.6px");
  });

  it("uses only the theme background when an image is unavailable", () => {
    const markup = renderToStaticMarkup(
      <ImageBackground startFrame={0} frame={0} durationInFrames={60} />,
    );
    expect(markup).not.toContain("<img");
    expect(markup).not.toContain("border-radius:50%");
    expect(markup).not.toContain("<svg");
  });
});
