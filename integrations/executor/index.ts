import { defineApp, router } from "apps";
import { deliveries, inbox, requirements, threads } from "./api.js";

export default defineApp(requirements, {
  tools: router(
    { inbox, threads, deliveries },
    {
      title: "Commentry",
      description:
        "Single-owner worktree and project inbox shared by Neovim, Pi, and coding agents.",
    },
  ),
});
