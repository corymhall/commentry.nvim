import { McpServer } from "apps";
import { Layer } from "effect";
import { McpProtocol } from "effect/ai";
import { CommentryTools, CommentryToolsLive } from "./api.ts";
import commentrySkill from "./skill/commentry/SKILL.md" with { type: "text" };
import reviewsReference from "./skill/commentry/references/reviews.md" with { type: "text" };

const CommentrySkill = McpServer.skill({
  uri: "skill://commentry/SKILL.md",
  files: {
    "SKILL.md": commentrySkill,
    "references/reviews.md": reviewsReference,
  },
});

const Mcp = Layer.mergeAll(
  McpServer.toolkit(CommentryTools).pipe(Layer.provide(CommentryToolsLive)),
  CommentrySkill,
).pipe(
  Layer.provide(
    McpServer.layerHttpRequestScoped({
      name: "commentry",
      version: "2.0.0",
      instructions:
        "Single-owner worktree and project inbox shared by Neovim, Pi, and coding agents. Load the commentry skill before calling inbox, threads, or deliveries tools.",
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28],
      cacheHints: { tools: { ttl: "1 hour", cacheScope: "private" } },
    }),
  ),
);

export const app = Mcp;
