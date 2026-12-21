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

## Configure managed identity

Run this once in the Azure tenant hosting the Function and ACI. The signed-in
operator needs permission to create an Entra application and service principal,
create a managed identity, and update the Function App settings. Keep the API
registration and identity for subsequent deployments.

```bash
team_resource_group=f1-fantazy-bot
team_identity_name=f1-fantasy-team-management-runner
team_tenant_id=$(az account show --query tenantId -o tsv)
az identity create --resource-group "$team_resource_group" --name "$team_identity_name" --location westeurope
team_identity_id=$(az identity show --resource-group "$team_resource_group" --name "$team_identity_name" --query id -o tsv)
team_principal_id=$(az identity show --resource-group "$team_resource_group" --name "$team_identity_name" --query principalId -o tsv)

team_app_object_id=$(az ad app create --display-name f1-fantasy-team-recommendation \
  --sign-in-audience AzureADMyOrg --query id -o tsv)
team_api_client_id=$(az ad app show --id "$team_app_object_id" --query appId -o tsv)
az rest --method PATCH --url "https://graph.microsoft.com/v1.0/applications/$team_app_object_id" \
  --headers Content-Type=application/json --body "{
    \"identifierUris\": [\"api://$team_api_client_id\"],
    \"api\": {\"requestedAccessTokenVersion\": 2},
    \"optionalClaims\": {\"accessToken\": [{\"name\": \"idtyp\"}]}
  }"
az ad sp create --id "$team_api_client_id"

az functionapp config appsettings set --resource-group "$team_resource_group" \
  --name f1-fantazy-bot-func --output none --settings \
  F1_TEAM_ACCOUNT_FINGERPRINT="$F1_TEAM_ACCOUNT_FINGERPRINT" \
  F1_TEAM_RECOMMENDATION_TENANT_ID="$team_tenant_id" \
  F1_TEAM_RECOMMENDATION_API_CLIENT_ID="$team_api_client_id" \
  F1_TEAM_RECOMMENDATION_RUNNER_PRINCIPAL_ID="$team_principal_id"
```

The Function allows the managed identity's principal ID at the recommendation
route. The ACI template attaches that identity and configures its client ID
for token acquisition. Neither the ACI identity nor the API registration needs
a client secret for the call. The job's Fantasy and storage credentials continue
to come from the existing Key Vault parameters.

## First manual run

Deploy the bot Function and publish the API-data image. During an editable
window with current projections, deploy the dedicated ACI with its default
dry-run command. Creation can launch the job immediately. Use an immutable
image digest for the pilot and fill in the verified bot fingerprint, the team
number (1–3), and the exact team name shown in the game.

```bash
az deployment group create --resource-group f1-fantazy-bot \
  --template-file infra/team-management/aci.json \
  --parameters @infra/team-management/aci.parameters.json \
  accountFingerprint="$F1_TEAM_ACCOUNT_FINGERPRINT" \
  teamName="$F1_MANAGED_TEAM_NAME" teamNumber="$F1_MANAGED_TEAM_NUMBER" \
  containerImage="$F1_TEAM_MANAGEMENT_IMAGE" \
  recommendationApiClientId="$team_api_client_id" runnerIdentityResourceId="$team_identity_id" \
  scheduled=false enableWrites=false
```

1. Review the team's swaps, boost, cost cap, and penalty in the dry-run output.
2. For the first real save, rerun the ACI deployment with `enableWrites=true`
   during the editable window. It recalculates from live inputs.
3. Verify the roster and boost against the result after reload. A live attempt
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

After the verified manual save, redeploy the dedicated ACI with scheduled
dry-run settings.

```bash
az deployment group create --resource-group f1-fantazy-bot \
  --template-file infra/team-management/aci.json \
  --parameters @infra/team-management/aci.parameters.json \
  accountFingerprint="$F1_TEAM_ACCOUNT_FINGERPRINT" \
  teamName="$F1_MANAGED_TEAM_NAME" teamNumber="$F1_MANAGED_TEAM_NUMBER" \
  containerImage="$F1_TEAM_MANAGEMENT_IMAGE" \
  recommendationApiClientId="$team_api_client_id" runnerIdentityResourceId="$team_identity_id" \
  scheduled=true enableWrites=false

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
propagate. For routine updates, keep the existing grants and explicitly pass
`enableSchedule=true` if the scheduler is enabled. Omitting this parameter
disables the schedule. The scheduler validates the shared race calendar and
skips other UTC years before it checks for a lock.

Verify the scheduled dry-run's UTC timing and output. Then redeploy the
scheduled ACI with `enableWrites=true`. Do this outside the one-hour start
window. The Logic App checks at `:45` every hour on Fridays and Saturdays
(UTC) and starts the idle ACI when lineup lock is within the next hour and
more than two minutes away. The worker opens the Fantasy session and
calculates as soon as it starts, with two minutes before lock as the submit
cutoff. The lock is Sprint start
on sprint weekends and qualifying start on regular weekends. The runner
verifies that timestamp against the official Fantasy schedule. The
scheduler can be disabled independently of the manual command.
