# Run an agent review trial

Use an isolated trial to check how an agent groups and publishes review topics.
Do not give the author agent a list of expected topics.

1. Seed the trial:

   ```sh
   mise run agent_trials -- seed-review tmp/my-review-trial
   ```

2. Give a fresh author agent the generated `request.txt`, the three trees under
   `source`, and the Commentry skills.
3. Route the agent's calls through the trial instead of the live inbox:

   ```sh
   mise run agent_trials -- call tmp/my-review-trial
   ```

4. Ask an independent reader to compare the saved topics and evidence with the
   source changes.
5. Check coverage, topic grouping, and exclusion of inherited changes. Do not
   require a fixed topic count or one topic per file.

The fixture includes intentional differences and an inherited parent change.
A bug-only review or one combined report does not cover the trial.
