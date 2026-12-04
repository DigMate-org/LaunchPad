/**
 * The delivery endpoints a task may ask for (#1560). The control side (`src/tasks/commands.ts`), the management command
 * schema and the model-facing tool schemas all read this one list, so a refusal, a description and the accepted values
 * never drift apart.
 */
export const taskEndpoints = ['report', 'review', 'reviewable_pull_request'] as const;
/** A development task is created only with this endpoint. */
export const developmentTaskEndpoint = 'reviewable_pull_request';
/** The wording shown to a model that must choose the field; it names every accepted value and the development mapping. */
export const taskEndpointDescription = 'Delivery endpoint: report (a written report), review (a formal GitHub review) or reviewable_pull_request (working code delivered as a pull request). A development task must use reviewable_pull_request, and intent and endpoint must agree.';
