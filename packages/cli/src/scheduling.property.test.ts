import * as fc from "fast-check";
import { expect, it } from "vitest";
import { resolveAskTrigger } from "./agent-ask.js";
import { plistContentFor, publishEnv } from "./backlog-schedule.js";

const token = fc.stringMatching(/^[a-zA-Z0-9_-]{1,24}$/);

it("preserves launchd execution context and escapes generated XML values", () => {
  fc.assert(
    fc.property(
      token,
      token,
      fc.constantFrom("auto" as const, "harvest" as const),
      (name, value, kind) => {
        const prefix = `/tmp/${name} & workspace`;
        const executable = `${prefix}/bin/node`;
        const script = `${prefix}/dist/${value}.js`;
        const xml = plistContentFor(kind, {
          command: executable,
          args: [script, "backlog", kind],
          workingDir: prefix,
          logPath: `${prefix}/out.log`,
          envPath: `${prefix}/bin:/usr/bin`,
          env: { MINIMAX_API_KEY: `test-${value}&<>` },
        });
        const escaped = prefix.replace("&", "&amp;");
        expect(xml).toContain(`<string>${escaped}/bin/node</string>`);
        expect(xml).toContain(`<string>${escaped}/dist/${value}.js</string>`);
        expect(xml).toMatch(
          new RegExp("<key>WorkingDirectory</key>\\s*<string>"),
        );
        expect(xml).toContain(`<string>${escaped}</string>`);
        expect(xml).toContain(`<string>${escaped}/bin:/usr/bin</string>`);
        expect(xml).toContain(`<string>test-${value}&amp;&lt;&gt;</string>`);
        expect(xml).not.toContain(prefix);
      },
    ),
    { seed: 9219 },
  );
});

it("uses configured publishing secrets before shell values and excludes unrelated variables", () => {
  fc.assert(
    fc.property(
      token,
      token,
      fc.constantFrom("MINIMAX_API_KEY", "YOUTUBE_REFRESH_TOKEN"),
      (shellToken, secretToken, key) => {
        const shell = { [key]: shellToken, PROPERTY_UNRELATED: "exclude" };
        expect(
          publishEnv(shell, { [key]: `configured-${secretToken}` }),
        ).toEqual({
          [key]: `configured-${secretToken}`,
        });
        expect(publishEnv(shell, {})).toEqual({ [key]: shellToken });
      },
    ),
    { seed: 5725 },
  );
});

it("keeps the no-ask flag authoritative under every supported trigger combination", () => {
  fc.assert(
    fc.property(
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom("off", "force", undefined),
      (ask, noAsk, value) => {
        const mode =
          noAsk || value === "off"
            ? "off"
            : ask || value === "force"
              ? "force"
              : "auto";
        expect(resolveAskTrigger({ ask, noAsk }, { VIDEO_ASK: value })).toEqual(
          { mode },
        );
      },
    ),
    { seed: 3898 },
  );
});
