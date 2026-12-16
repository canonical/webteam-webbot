// Shared types for multi-model pull request reviews.

export type Effort = "low" | "medium" | "high";

// How the models of a review run: all at once, or one after another.
export type ReviewMode = "parallel" | "sequential";

export interface Preset {
  description: string;
  mode: ReviewMode;
  // Model names, keys of AgentsConfig.models.
  models: string[];
  effort?: Effort;
  // Parallel only: merge the findings of every model into one summary.
  synthesize?: boolean;
}

// What a person asked for, after resolving the preset and the options.
export interface ReviewRequest {
  preset: string;
  mode: ReviewMode;
  models: string[];
  effort?: Effort;
  synthesize: boolean;
  // Sequential only: commit each model's suggestions before the next model
  // reviews.
  commitBetweenSteps: boolean;
  // Commit every suggestion still open before handing back to the author.
  commitBeforeHandover: boolean;
}

export interface PullRef {
  owner: string;
  repo: string;
  number: number;
}

// Who asked, and from where, so that the bot can answer in the same place.
export interface Requester {
  source: "github-comment" | "github-menu" | "github-auto" | "mattermost";
  // GitHub login, when the request came from GitHub.
  githubLogin?: string;
  // Mattermost channel and thread to report to.
  mattermostChannelId?: string;
  mattermostRootId?: string;
}

export type Severity = "bug" | "security" | "tests" | "performance" | "other";

// A search and replace edit on one file of the pull request.
export interface Suggestion {
  old: string;
  new: string;
}

export interface Finding {
  path: string;
  line: number;
  severity: Severity;
  title: string;
  body: string;
  suggestion?: Suggestion;
}

export interface ModelReview {
  model: string;
  modelId: string;
  summary: string;
  findings: Finding[];
  // Findings the model raised that were not on a line the pull request
  // changes. They go in the review body instead of inline.
  offDiff: Finding[];
  costUsd: number;
  // Set when the model could not review, e.g. the provider failed.
  error?: string;
}

export interface StepResult {
  step: number;
  review: ModelReview;
  // Suggestions committed after this step, and the commit.
  applied: Finding[];
  skipped: { finding: Finding; reason: string }[];
  commitSha?: string;
}

export interface ReviewOutcome {
  request: ReviewRequest;
  steps: StepResult[];
  // Commit made before handing back, with every suggestion still open.
  handover?: {
    applied: Finding[];
    skipped: { finding: Finding; reason: string }[];
    commitSha?: string;
  };
  synthesis?: string;
  costUsd: number;
  stoppedEarly?: string;
}
