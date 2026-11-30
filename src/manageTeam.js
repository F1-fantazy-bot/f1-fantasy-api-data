require('dotenv').config();

const { setTimeout: wait } = require('node:timers/promises');
const { runTeamManagement, requireState, TeamJobError } = require('./teamManagement/run');
const { createTeamStorage } = require('./teamManagement/storage');
const { createTeamBrowser } = require('./teamManagement/browser');
const { createRecommendationClient } = require('./teamManagement/recommendationClient');
const api = require('./f1FantasyApiService');
const telegram = require('./telegramService');

async function main() {
  const env = process.env;
  const args = new Set(process.argv.slice(2));
  requireState([...args].every((arg) => ['--scheduled', '--dry-run', '--commit'].includes(arg)) &&
    !(args.has('--commit') && args.has('--dry-run')), 'invalid_team_management_arguments');
  const dryRun = !args.has('--commit');
  const scheduled = args.has('--scheduled');
  if (!dryRun) {
    requireState(env.F1_TEAM_WRITES_ENABLED === 'true' &&
      (!scheduled || env.F1_TEAM_SCHEDULED_WRITES_ENABLED === 'true'),
    'live_team_writes_disabled');
  }
  const target = { account: env.F1_TEAM_ACCOUNT_FINGERPRINT, teamNo: Number(env.F1_MANAGED_TEAM_NUMBER),
    teamName: env.F1_MANAGED_TEAM_NAME };
  requireState(/^[a-f0-9]{64}$/.test(target.account || '') && [1, 2, 3].includes(target.teamNo) &&
    target.teamName?.trim(), 'missing_verified_team_configuration');
  env.F1_TEAM_MANAGEMENT = 'true';

  const result = await runTeamManagement({
    target, scheduled, dryRun, wait,
    storage: createTeamStorage(env),
    game: createTeamBrowser({ api, dryRun }),
    recommend: createRecommendationClient(env),
  });
  console.log(JSON.stringify(result));
}

main().catch(async (error) => {
  const code = error instanceof TeamJobError ? error.code : 'team_management_failed';
  console.error(code);
  if (process.env.TELEGRAM_BOT_TOKEN) {
    try {
      await telegram.notifyError(new Error(`Bot team management: ${code}`));
    } catch {
      console.error('team_management_notification_failed');
    }
  }
  process.exitCode = 1;
}).finally(() => api.close());
