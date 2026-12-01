export const SECRET_RUNNER_DIR: '/run/bot-runner';
export const SECRET_AGENT_SOCKET: '/run/bot-runner/secret-agent.sock';
export const SECRET_COMMAND_TYPES: readonly ['command', 'workspace_command'];
export const SECRET_AGENT_TYPES: readonly [
  'workspace_agent_config',
  'workspace_agent_start',
  'workspace_agent_continue',
  'workspace_harness_start',
];
export const SECRET_GRANT_RE: RegExp;

export interface SecretGrantPayload {
  grant: string;
  scope: 'project' | 'assistant';
  default_project?: string;
}

export function validSecretGrant(value: unknown): SecretGrantPayload;
