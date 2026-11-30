# Bot team management

The team job uses the API-data Playwright image. Its entry point is
`src/manageTeam.js`. The weekly and locked scrapes continue to run `index.js`.

## Identify the bot account

Run this from the API-data checkout with its existing `.env` and Playwright
installation. It prints the account fingerprint used by the Function and the
runner. It opens a Fantasy session and reads the account identity.

```bash
node --env-file=.env - <<'JS'
const api = require('./src/f1FantasyApiService');
const { fingerprint } = require('./src/teamManagement/teamState');

(async () => {
  try {
    const session = await api.init();
    console.log(fingerprint(session.SocialId));
  } finally {
    await api.close();
  }
})().catch(() => {
  console.error('Could not verify the Fantasy bot account');
  process.exitCode = 1;
});
JS
```

## First manual run

1. Deploy the bot Function with `botTeamRecommendation`. Set
   `F1_TEAM_ACCOUNT_FINGERPRINT` in the Telegram Function App. The account
   fingerprint is the SHA-256 hex digest of the
   verified Fantasy sign-in response's `SocialId` as a string. Create a
   function-level key for this endpoint and save it as
   `f1-team-recommendation-function-key` in the existing Key Vault.
2. Configure the job with the same account fingerprint, the target team
   number in `F1_MANAGED_TEAM_NUMBER` (1–3), the exact `F1_MANAGED_TEAM_NAME` shown in the game, the endpoint
   `F1_TEAM_RECOMMENDATION_URL`, and the function-specific
   `F1_TEAM_RECOMMENDATION_KEY`. It also uses the existing
   `F1_FANTASY_EMAIL`, `F1_FANTASY_PASSWORD`, and Azure Storage settings. Supply
   secrets through the environment or Key Vault.
3. During an editable window with current projections, run
   `npm run manage:team -- --dry-run`. It validates the lineup and stages the
   confirmation screen. Check the swaps, boost, cost cap, and penalty in its
   output. For the first real save, set `F1_TEAM_WRITES_ENABLED=true` and run
   `npm run manage:team -- --commit`. It recalculates from live inputs.
4. Verify the roster and boost against the result after reload. A live attempt
   keeps a per-team Blob journal in `team-management/`. If a save is uncertain,
   compare the recorded target with the official team screen. Treat that
   round as requiring operator review and leave the journal available for
   investigation. Later rounds have independent records.

A mismatched round, active chip, or incomplete confirmation ends the job
before saving. A live save requires a projection updated since FP1. Dry runs
also accept early projections from up to 14 days before FP1 for that race.
Use a projection with a race, circuit, or locality name matching the calendar. The portion before the first
period in `SimulationName` is used for this match. The job requires a verified
previous lineup, so a first-ever race without a baseline is skipped.

## Azure scheduling

After the verified manual save, publish the API-data image and deploy the
dedicated container. Use the immutable image digest for the pilot. The ACI
deployment defaults to dry-run. Creation may launch the job immediately.

```bash
az deployment group create --resource-group f1-fantazy-bot \
  --template-file infra/team-management/aci.json \
  --parameters @infra/team-management/aci.parameters.json \
  accountFingerprint="$F1_TEAM_ACCOUNT_FINGERPRINT" \
  teamName="$F1_MANAGED_TEAM_NAME" teamNumber="$F1_MANAGED_TEAM_NUMBER" \
  containerImage="$F1_TEAM_MANAGEMENT_IMAGE" scheduled=true enableWrites=false

az deployment group create --resource-group f1-fantazy-bot \
  --template-file infra/team-management/scheduler.json \
  --parameters @infra/team-management/scheduler.parameters.json \
  calendarStorageAccountName=f1fantazybot9eca grantCalendarReader=true
```

Use an Azure identity that can grant the scheduler's Blob Data Reader role
for the second command. Use the existing `scripts/grant-runner-msi.sh` with
`ACI_NAME=f1-fantasy-team-management-aci` and
`LOGIC_APP_NAME=f1-fantasy-team-management-scheduler` to grant Contributor on
that ACI. Redeploy the scheduler with `enableSchedule=true` after the grants
propagate. Routine updates use the existing access grants.

Verify the scheduled dry-run's UTC timing and output. Then redeploy the
scheduled ACI with `enableWrites=true`. Do this outside the 15-minute start
window. The worker starts calculating at lock minus ten minutes and treats
lock minus two minutes as the latest submit time. The scheduler can be
disabled independently of the manual command.
