const { TeamJobError, requireState } = require('./run');

function createRecommendationClient(env = process.env, request = fetch) {
  let endpoint;
  try {
    endpoint = new URL(env.F1_TEAM_RECOMMENDATION_URL);
  } catch {
    throw new TeamJobError('recommendation_endpoint_missing');
  }
  requireState(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password &&
    !endpoint.search && !endpoint.hash && endpoint.pathname === '/api/botTeamRecommendation' &&
    typeof env.F1_TEAM_RECOMMENDATION_KEY === 'string' && env.F1_TEAM_RECOMMENDATION_KEY.length > 0,
  'invalid_recommendation_endpoint');

  return async (state, { preview }) => {
    const { account, teamNo, season, round, lockAt, current, previous, budget, transferAllowance } = state;
    try {
      const result = await request(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-functions-key': env.F1_TEAM_RECOMMENDATION_KEY },
        body: JSON.stringify({ account, teamNo, season, round, lockAt, current, previous, budget, transferAllowance, preview }),
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
      });
      const response = await result.json();
      if (!result.ok) {
        const allowed = new Set(['simulation_not_current', 'race_or_deadline_mismatch', 'projection_unavailable',
          'team_not_allowed', 'team_recommendation_disabled', 'constructor_identity_mismatch', 'current_roster_unpriced']);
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
