import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import { parseArticle } from "@video/draft";
import {
  applyVoiceCastRewrite,
  createVoiceCastChat,
  proposeVoiceCastRewrites,
} from "@video/make";
import { resolveProjectDir } from "./project-path.js";
import {
  enforceProductionGates,
  productionProjectContext,
} from "./production-gates.js";

const PROPOSAL = "voice-cast-proposal.json";

interface VoiceCastProposal {
  sourceSha256: string;
  narrations: Record<string, string>;
}

function isProposal(value: unknown): value is VoiceCastProposal {
  if (value === null || typeof value !== "object") return false;
  const { sourceSha256, narrations } = value as Partial<VoiceCastProposal>;
  return (
    typeof sourceSha256 === "string" &&
    narrations !== null &&
    typeof narrations === "object" &&
    !Array.isArray(narrations) &&
    Object.values(narrations).every(
      (text) => typeof text === "string" && text.trim() !== "",
    )
  );
}

export async function runVoiceCastCommand(
  project: string,
  opts: { cwd?: string; apply?: boolean },
): Promise<number> {
  const resolved = resolveProjectDir(project, opts.cwd);
  if (!resolved.ok) {
    console.error(resolved.message);
    return 1;
  }
  const root = resolved.root;
  try {
    const markdown = await readFile(path.join(root, "article.md"), "utf8");
    const sourceSha256 = createHash("sha256").update(markdown).digest("hex");
    const article = parseArticle(markdown);
    const proposalFile = path.join(root, PROPOSAL);
    if (opts.apply) {
      const proposal: unknown = JSON.parse(
        await readFile(proposalFile, "utf8"),
      );
      if (!isProposal(proposal))
        throw new Error(`Invalid proposal in ${PROPOSAL}`);
      if (proposal.sourceSha256 !== sourceSha256) {
        throw new Error(
          "article.md changed. Prepare and review a new voice cast proposal.",
        );
      }
      const count = Object.keys(proposal.narrations).length;
      if (count === 0) {
        console.log("The proposal has no narration edits.");
        return 0;
      }
      await applyVoiceCastRewrite(root, article, proposal.narrations);
      console.log(
        `Applied ${count} narration edit(s) to article.md. Original saved in article.md.bak.`,
      );
      return 0;
    }

    const gate = enforceProductionGates({
      ...productionProjectContext(root, opts.cwd),
      projectArg: project,
      command: "voice-cast",
    });
    if (gate !== null) return gate;
    const narrations = await proposeVoiceCastRewrites(
      root,
      article,
      createVoiceCastChat(),
    );
    const proposal: VoiceCastProposal = { sourceSha256, narrations };
    await writeFile(
      proposalFile,
      JSON.stringify(proposal, null, 2) + "\n",
      "utf8",
    );
    for (const scene of article.scenes) {
      if (!Object.hasOwn(narrations, scene.id)) continue;
      console.log(
        `${scene.id}\n- ${scene.narration.trim()}\n+ ${narrations[scene.id]}`,
      );
    }
    console.log(
      Object.keys(narrations).length === 0
        ? "No narration edits proposed."
        : `Review ${proposalFile}, then rerun this command with --apply to approve the edits.`,
    );
    return 0;
  } catch (error) {
    console.error(`voice-cast: ${(error as Error).message}`);
    return 1;
  }
}

export function registerVoiceCast(program: Command): void {
  program
    .command("voice-cast")
    .argument("<project>", "project name or path")
    .description(
      "propose narration edits for casting, then apply them after review",
    )
    .option("--cwd <dir>", "base directory for the project")
    .option(
      "--apply",
      "approve and apply the saved proposal to the reviewed article",
    )
    .action(
      async (project: string, opts: { cwd?: string; apply?: boolean }) => {
        process.exitCode = await runVoiceCastCommand(project, opts);
      },
    );
}
