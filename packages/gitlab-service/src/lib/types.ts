import type {
  ForgeRepository,
  ReadyLabeledIssue,
} from "@ready-for-agent/forge-contract"

/**
 * Forge-neutral CI Gate kind for the synthesized GitLab Project pipeline.
 * Identity is the numeric project id, not a pipeline name or job id.
 */
export const GITLAB_CI_GATE_KIND = "project-pipeline"

export type GitLabRepository = ForgeRepository

export type GitLabReadyLabeledIssue = ReadyLabeledIssue
