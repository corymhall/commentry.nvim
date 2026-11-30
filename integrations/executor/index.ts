import { defineApp, router } from "apps";
import { requirements, v2 } from "./v2-api.js";

export default defineApp(requirements, {
  tools: router(
    { v2 },
    {
      title: "Commentry",
      description:
        "Workspace and worktree inbox shared by Neovim, Rex and coding agents.",
    },
  ),
});
