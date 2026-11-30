const { ManagedIdentityCredential } = require('@azure/identity');
const { TeamJobError, requireState } = require('./run');

const guid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function createRecommendationClient(env = process.env, request = fetch, credential) {
  let endpoint;
  try {
    endpoint = new URL(env.F1_TEAM_RECOMMENDATION_URL);
  } catch {
    throw new TeamJobError('recommendation_endpoint_missing');
  }
  requireState(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password &&
    !endpoint.search && !endpoint.hash && endpoint.pathname === '/api/botTeamRecommendation',
  'invalid_recommendation_endpoint');
  const apiClientId = env.F1_TEAM_RECOMMENDATION_API_CLIENT_ID;
  const runnerClientId = env.F1_TEAM_RECOMMENDATION_RUNNER_CLIENT_ID;
  requireState(guid.test(apiClientId || '') && guid.test(runnerClientId || ''), 'invalid_recommendation_identity');
  const identity = credential ?? new ManagedIdentityCredential({ clientId: runnerClientId });

  return async (state, { preview }) => {
    const { account, teamNo, season, round, lockAt, current, previous, budget, transferAllowance } = state;
    try {
      const signal = AbortSignal.timeout(60_000);
      const accessToken = await identity.getToken(`api://${apiClientId.toLowerCase()}/.default`, { abortSignal: signal });
      requireState(accessToken?.token, 'recommendation_identity_unavailable');
      const result = await request(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken.token}` },
        body: JSON.stringify({ account, teamNo, season, round, lockAt, current, previous, budget, transferAllowance, preview }),
        redirect: 'error',
        signal,
      });
      const response = await result.json();
      if (!result.ok) {
        const allowed = new Set(['simulation_not_current', 'race_or_deadline_mismatch', 'projection_unavailable',
          'team_not_allowed', 'team_recommendation_disabled', 'constructor_identity_mismatch', 'current_roster_unpriced',
          'invalid_team_runner_token', 'team_runner_not_allowed']);
        throw new TeamJobError(allowed.has(response?.error) ? response.error : 'recommendation_failed');
      }
      return response;
    } catch (error) {
      if (error instanceof TeamJobError) throw error;
      throw new TeamJobError('recommendation_unavailable');
    }
  };
}

module.exports = { createRecommendationClient };
