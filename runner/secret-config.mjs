// Secret broker context of a project or assistant computer (#1464), shared by the manager, the runner daemon,
// the secret broker and the control plane. Carries only a short-lived opaque grant secret (`rsec_...`) and scope
// metadata; secret plaintext values stay exclusively on the control plane until requested in memory.

export const SECRET_RUNNER_DIR = '/run/bot-runner';
export const SECRET_AGENT_SOCKET = `${SECRET_RUNNER_DIR}/secret-agent.sock`;

// Request types that start processes which may access project secrets through the local SecretBroker.
export const SECRET_COMMAND_TYPES = Object.freeze(['command', 'workspace_command']);
export const SECRET_AGENT_TYPES = Object.freeze([
  'workspace_agent_config',
  'workspace_agent_start',
  'workspace_agent_continue',
  'workspace_harness_start',
]);

export const SECRET_GRANT_RE = /^rsec_[A-Za-z0-9_-]{43}$/;
const projectNameRe = /^[^\s\0\x01-\x1f\x7f]{1,200}$/;

const fail = () => {
  throw Object.assign(new Error('invalid_secret_grant'), { code: 'invalid_secret_grant' });
};

/**
 * Validates the secret grant payload attached out-of-band to process-starting runner calls.
 * Never carries secret values, keys or credentials other than the opaque one-time `rsec_...` grant token.
 */
export function validSecretGrant(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  const allowedKeys = ['grant', 'scope', 'default_project'];
  if (Object.keys(value).some(key => !allowedKeys.includes(key))) fail();
  if (typeof value.grant !== 'string' || !SECRET_GRANT_RE.test(value.grant)) fail();
  if (value.scope !== 'project' && value.scope !== 'assistant') fail();
  let defaultProject;
  if (value.default_project !== undefined) {
    if (typeof value.default_project !== 'string' || !projectNameRe.test(value.default_project)) fail();
    defaultProject = value.default_project;
  }
  return {
    grant: value.grant,
    scope: value.scope,
    ...(defaultProject !== undefined ? { default_project: defaultProject } : {}),
  };
}
