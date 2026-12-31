import type { RunGitHub } from "./github-runtime"
import { policyInstructions, runPolicy, type RunPolicy } from "../permissions"

export function delivers(github: RunGitHub | undefined, policy: RunPolicy | undefined, kind: string | undefined): github is RunGitHub & { branch: string } {
  return Boolean(github?.issueId && github.branch) && kind !== 'plan' && !runPolicy(policy).readOnly
}

/** Appended to the harness's system prompt (or the first message). */
export function runInstructions(worktree: string, policy?: RunPolicy, github?: RunGitHub, kind?: string, lifecycle?: 'goal', standaloneThread = false,
  questionTool?: 'request_user_input' | 'AskUserQuestion'): string {
  const goal = lifecycle === 'goal'
  const permissions = runPolicy(policy)
  const readOnly = permissions.readOnly === true
  return [
    "You are running as a Mikka agent in this git worktree:",
    `${worktree}`,
    "Rules for this run:",
    ...policyInstructions(permissions),
    ...(github ? [
      readOnly
        ? "- Git and gh have the person's own GitHub credential. Keep the repository and remote unchanged. Never print, copy or store the credential."
        : "- Git and gh have the person's own GitHub credential, as if they ran `gh auth login`: clone, fetch, commit, push, open pull requests and comment on any repository they authorized, as the task needs. Never print, copy or store the credential.",
    ] : []),
    ...(readOnly ? [] : standaloneThread ? [
      "- Work in the current thread's directory. Keep changes here for follow-up messages. Only publish changes if the person requests it.",
    ] : delivers(github, policy, kind) ? [
      `- You own delivery to https://github.com/${github.repository}. Keep the current local branch. Commit your tested work and push HEAD to ${github.branch} using the HTTPS repository URL. Never force-push.`,
      `- Open or update the task pull request with gh, using head ${github.branch}. Its body must end with <!-- mikka-issue:${github.issueId} --> so Mikka can attach the result.`,
      ...(github.subscribePr ? [
        ...(github.draft ? ['- Open the pull request as a draft.'] : []),
        '- Immediately call `watch_pr` on the mikka MCP server with the PR URL and pushed SHA. Keep working while CI runs.',
        ...(goal ? [] : ['- When local work is complete and CI still needs to run or repair, call `submit` with the active subscription receipt as awaitingCi. The same thread gets the result. Leave the worktree clean.']),
        '- On a CI event, use gh pr checks <PR URL> --required to verify the latest PR head. If you fix a failure, push to the same PR and call `watch_pr` with the new SHA. Report that CI passed only after all required checks ran successfully.',
      ] : [
        '- Run gh pr checks <PR URL> --watch. Read failing CI logs, fix the code, test, commit and push again, and repeat until every check has finished successfully. A queued, pending, missing or failed check is not a successful delivery.',
      ]),
      ...(goal ? ['- Finish the goal after CI passes for the final pushed commit and the worktree is clean.']
        : github.subscribePr ? []
          : ['- Only submit after CI passes for the final pushed commit and the worktree is clean. Do not change files after the final successful CI run.']),
    ] : github ? [] : [goal ? "- Keep work in the current worktree. Leave commits, pushes and branch changes to the thread owner."
      : "- Do not commit, push or switch branches. Mikka verifies, commits and pushes your work after you hand it in."]),
    ...(goal ? [
      "- Run every command in the foreground. Codex can continue with another turn until the goal is complete.",
      "- Use the native goal tools to track progress and mark the goal complete after verifying the objective.",
    ] : [
      ...(readOnly ? [] : ["- Run every command in the foreground. Nothing keeps running after your turn: when your turn ends, the run ends."]),
      ...(standaloneThread ? [] : ["- When the task is done and checked, call the `submit` tool of the `mikka` MCP server with a short summary. That is the only way to finish successfully."]),
    ]),
    standaloneThread ? "- Use the thread and existing facts."
      : "- First use the issue and existing facts. Call `report_blocked` only for a real external blocker such as a service outage, quota or sign-in.",
    "- Never ask anyone for permission or approval. Never invent authorization.",
    questionTool ? `- Use \`${questionTool}\` for a genuinely unresolved product decision or missing information.`
      : standaloneThread ? "- Include any missing information you need from the person in your reply."
        : "- Call `request_help` for missing task context and `ask_human` for an unresolved product decision.",
    ...(goal || standaloneThread ? [] : ["- Ending your turn without calling one of these tools counts as unfinished work."]),
  ].join("\n")
}
