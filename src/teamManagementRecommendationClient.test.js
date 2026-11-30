const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createRecommendationClient } = require('./teamManagement/recommendationClient');

const apiClientId = '11111111-1111-1111-1111-111111111111';
const env = {
  F1_TEAM_RECOMMENDATION_URL: 'https://example.com/api/botTeamRecommendation',
  F1_TEAM_RECOMMENDATION_API_CLIENT_ID: apiClientId,
  F1_TEAM_RECOMMENDATION_RUNNER_CLIENT_ID: '22222222-2222-2222-2222-222222222222',
};

test('uses a scoped managed identity token and preserves the requested team', async () => {
  const credential = { getToken: async (scope) => {
    assert.equal(scope, `api://${apiClientId}/.default`);

    return { token: 'azure-access-token' };
  } };
  const request = async (url, options) => {
    assert.equal(url.href, env.F1_TEAM_RECOMMENDATION_URL);
    assert.deepEqual(options.headers, {
      'Content-Type': 'application/json', Authorization: 'Bearer azure-access-token',
    });
    assert.equal(options.redirect, 'error');
    assert.deepEqual(JSON.parse(options.body), { teamNo: 3, preview: true });

    return Response.json({ round: 23 });
  };

  const recommend = createRecommendationClient(env, request, credential);
  assert.deepEqual(await recommend({ teamNo: 3 }, { preview: true }), { round: 23 });
});

test('does not call the Function when the runner has no token', async () => {
  const recommend = createRecommendationClient(env, () => assert.fail('request sent without identity'),
    { getToken: async () => null });
  await assert.rejects(recommend({ teamNo: 1 }, { preview: true }), { code: 'recommendation_identity_unavailable' });
});
