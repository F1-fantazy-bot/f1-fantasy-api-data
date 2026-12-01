const test = require('node:test');
const assert = require('node:assert/strict');
const { runTeamManagement, selectRace } = require('./teamManagement/run');
const { parseConfirmation, matchesSubmission } = require('./teamManagement/browser');
const { fingerprint, matchesTeamName, officialFixture, readTeamState } = require('./teamManagement/teamState');

function fixture() {
  let now = Date.parse('2026-12-05T13:45:00Z');
  const target = { account: 'test', teamNo: 1 };
  const current = { drivers: ['1', '2', '3', '4', '5'], constructors: ['10', '11'], boost: '1' };
  const next = { ...current, drivers: ['1', '2', '3', '4', '6'], boost: '6' };
  const race = {
    season: '2026', round: '1', raceName: 'Fixture GP', date: '2026-12-06', time: '13:00:00Z',
    Qualifying: { date: '2026-12-05', time: '14:00:00Z' },
  };
  const calendar = { fetchedAt: '2026-12-01T13:00Z', MRData: { offset: '0', total: '1', limit: '100',
    RaceTable: { season: '2026', Races: [race] } } };
  const snap = { ...target, season: 2026, round: 1, lockAt: '2026-12-05T14:00:00.000Z',
    editable: true, chipActive: false, current, previous: current, budget: 110, transferAllowance: 0 };
  const proposal = { season: snap.season, round: snap.round, lockAt: snap.lockAt,
    lineup: next, budget: 110, totalPrice: 100, transfers: 1, penalty: 10, projectedPoints: 100 };
  const journal = new Map();
  const writes = [];
  const log = [];
  const setup = {
    target, clock: () => now, wait: async (delay) => { now += delay; },
    storage: { calendar: async () => calendar, withJournal: async (_, use) => use({
      read: (key) => journal.get(key), write: async (key, val) => { journal.set(key, val); log.push(val.status); },
    }) },
    game: {
      open: async () => {},
      state: async () => snap,
      stage: async () => ({ lineup: next, remaining: 10, transfers: 1, penalty: 10 }),
      save: async () => { writes.push(next); log.push('clicked'); },
      readSaved: async () => next,
    },
    recommend: async (_, { preview }) => {
      log.push(new Date(now).toISOString());
      return { ...proposal, preview };
    },
  };
  return { setup, writes, journal, snap, proposal, race, calendar, log, setNow: (value) => { now = Date.parse(value); } };
}

test('dry-run stages an exact draft and keeps writes disabled', async () => {
  const { setup, writes, journal } = fixture();
  assert.equal((await runTeamManagement(setup)).status, 'preview');
  assert.equal(writes.length, 0);
  assert.equal(journal.size, 0);
});

test('scheduled run calculates at T-10, journals before Save, and verifies once', async () => {
  const { setup, writes, journal, log, setNow } = fixture();
  const options = { ...setup, dryRun: false, scheduled: true };
  setNow('2026-12-05T13:29:59Z');
  assert.equal((await runTeamManagement(options)).reason, 'outside_run_window');
  assert.equal(writes.length, 0);
  setNow('2026-12-05T13:30:00Z');
  assert.equal((await runTeamManagement(options)).status, 'verified');
  assert.deepEqual(log, ['2026-12-05T13:50:00.000Z', 'submitted', 'clicked', 'verified']);
  assert.equal((await runTeamManagement(options)).status, 'already_verified');
  assert.equal(writes.length, 1);
  assert.equal(journal.get('2026:1').status, 'verified');
});

test('an unknown save blocks replays', async () => {
  const { setup, writes, journal } = fixture();
  setup.game.readSaved = async () => null;
  await assert.rejects(runTeamManagement({ ...setup, dryRun: false }), /save_requires_reconciliation/);
  await assert.rejects(runTeamManagement({ ...setup, dryRun: false }), /previous_save_requires_reconciliation/);
  assert.equal(writes.length, 1);
  assert.equal(journal.get('2026:1').status, 'uncertain');
});

test('cutoff, active chip, changed roster, and mismatched site penalty prevent Save', async (t) => {
  await t.test('cutoff', async () => {
    const { setup, writes, setNow } = fixture();
    setNow('2026-12-05T13:58:00Z');
    assert.equal((await runTeamManagement({ ...setup, dryRun: false })).reason, 'outside_run_window');
    assert.equal(writes.length, 0);
  });
  await t.test('active chip', async () => {
    const { setup, writes, snap } = fixture();
    snap.chipActive = true;
    await assert.rejects(runTeamManagement({ ...setup, dryRun: false }), /team_locked_or_chip_active/);
    assert.equal(writes.length, 0);
  });
  await t.test('changed lineup', async () => {
    const { setup, writes, snap } = fixture();
    const stage = setup.game.stage;
    setup.game.stage = async () => {
      setup.game.state = async () => ({ ...snap, current: { ...snap.current, boost: '2' } });
      return stage();
    };
    await assert.rejects(runTeamManagement({ ...setup, dryRun: false }), /team_changed_or_cutoff/);
    assert.equal(writes.length, 0);
  });
  await t.test('wrong penalty', async () => {
    const { setup, writes, proposal } = fixture();
    setup.game.stage = async () => ({ lineup: proposal.lineup, remaining: 10, transfers: 1, penalty: 0 });
    await assert.rejects(runTeamManagement({ ...setup, dryRun: false }), /confirmation_does_not_match/);
    assert.equal(writes.length, 0);
  });
});

test('selects the earliest qualifying session on a sprint weekend', () => {
  const { calendar, race } = fixture();
  race.Sprint = { date: '2026-12-05', time: '10:00:00Z' };
  const now = Date.parse('2026-12-04T13:50:00Z');
  assert.throws(() => selectRace(calendar, now), /unknown_team_lock/);
  race.SprintQualifying = { date: '2026-12-04', time: '14:00:00Z' };
  assert.equal(selectRace(calendar, now).lockAt, '2026-12-04T14:00:00.000Z');
  race.SprintShootout = race.SprintQualifying;
  delete race.SprintQualifying;
  assert.equal(selectRace(calendar, now).lockAt, '2026-12-04T14:00:00.000Z');
  race.Qualifying = { date: '2026-12-04', time: '13:00:00Z' };
  assert.equal(selectRace(calendar, now).lockAt, '2026-12-04T13:00:00.000Z');
  assert.equal(selectRace(calendar, Date.parse('2026-12-20T10:00:00Z')), null);
});

test('official sprint fixture must confirm the earliest qualifying lock', () => {
  const sprintQualifying = { SessionType: 'Sprint Qualifying', GamedayId: 2,
    SessionStartDateISO8601: '2026-12-04T14:00:00Z', IsPostponed: 0, IsLive: 0, MatchStatus: '1' };
  const sprint = { ...sprintQualifying, SessionType: 'Sprint', SessionStartDateISO8601: '2026-12-05T10:00:00Z' };
  const qualifying = { ...sprintQualifying, SessionType: 'Qualifying', SessionStartDateISO8601: '2026-12-05T14:00:00Z' };
  const schedule = { fixtures: [qualifying, sprint, sprintQualifying] };
  const race = { round: 2, sprint: true, lock: Date.parse(sprintQualifying.SessionStartDateISO8601) };
  assert.equal(officialFixture(schedule, race), sprintQualifying);
  assert.throws(() => officialFixture(schedule, { ...race, lock: Date.parse(sprint.SessionStartDateISO8601) }),
    /official_deadline_mismatch/);
  assert.throws(() => officialFixture({ fixtures: [qualifying, sprint] }, race), /official_deadline_mismatch/);
});

test('reads the signed-in confirmation format including the cumulative penalty', () => {
  assert.deepEqual(parseConfirmation('Summary\nFree Transfers Made\n2 of 2\nAdditional Transfers Made\n1 (-10 pts)\nRemaining Cost Cap\n$1.4M\nChip Activated\nNone'),
    { transfers: 3, penalty: 10, remaining: 1.4 });
});


test('save request must match the confirmed game day, team, players and captain', () => {
  const { proposal } = fixture();
  const expected = { lineup: proposal.lineup, round: proposal.round, teamNo: 1 };
  const body = { playerId: ['11', '10', '6', '4', '3', '2', '1'],
    gamedayId: '1', teamNumber: 1, captainPlayerid: 6, isWildCard: 0 };
  assert.equal(matchesSubmission(body, expected), true);
  for (const patch of [{ teamNumber: 2 }, { gamedayId: 2 }, { isWildCard: 1 },
    { captainPlayerid: 5 }, { playerId: ['11', '10', '6', '4', '3', '2', '9'] }]) {
    assert.equal(matchesSubmission({ ...body, ...patch }, expected), false);
  }
});

test('unchanged plans skip staging and a boost-only plan can be saved', async () => {
  const unchanged = fixture();
  unchanged.proposal.lineup = unchanged.snap.current;
  unchanged.proposal.transfers = 0;
  unchanged.proposal.penalty = 0;
  assert.equal((await runTeamManagement({ ...unchanged.setup, dryRun: false })).status, 'no_change');
  assert.equal(unchanged.writes.length, 0);

  const changed = fixture();
  const boostOnly = { ...changed.snap.current, boost: '2' };
  Object.assign(changed.proposal, { lineup: boostOnly, transfers: 0, penalty: 0 });
  changed.setup.game.stage = async () => ({ lineup: boostOnly, remaining: 10, transfers: 0, penalty: 0 });
  changed.setup.game.readSaved = async () => boostOnly;
  assert.equal((await runTeamManagement({ ...changed.setup, dryRun: false })).status, 'verified');
  assert.equal(changed.writes.length, 1);
});


test('matches the encoded F1 API team name with the configured display name', () => {
  assert.equal(matchesTeamName('the%20best%20bot', 'the best bot'), true);
  assert.equal(matchesTeamName('the%20best%20bot%202', 'the best bot'), false);
  assert.equal(matchesTeamName(undefined, 'the best bot'), false);
});

test('reads an overdrawn live transfer counter after a Final Fix archive', async () => {
  const lockAt = '2026-12-05T14:00:00.000Z';
  const race = { round: 3, season: 2026, lock: Date.parse(lockAt), lockAt };
  const target = { teamNo: 1, teamName: 'Bot', account: fingerprint('123') };
  const drivers = ['1', '2', '3', '4', '5', '6', '7'];
  const constructors = ['10', '11'];
  const roster = new Map([...drivers.map((id) => [id, { kind: 'driver' }]),
    ...constructors.map((id) => [id, { kind: 'constructor' }])]);
  const original = [...drivers.slice(0, 5), ...constructors];
  const current = [...drivers.slice(2), ...constructors];
  const playerRows = (ids) => ids.map((id) => ({ id }));
  const team = { teamno: 1, teamname: 'Bot', boosterid: 0, capplayerid: 3, usersubs: 2,
    gd_initial_team: original, playerid: playerRows(current),
    team_info: { userSubsleft: -1, maxTeambal: 100, teamVal: 99 } };
  const previous = { teamno: 1, boosterid: 5, playerid: playerRows([...original, '6']) };
  const api = {
    getSession: () => ({ SocialId: '123' }),
    getRaceSchedule: async () => ({ fixtures: [{ GamedayId: 3, SessionType: 'Qualifying',
      SessionStartDateISO8601: lockAt, IsPostponed: 0, IsLive: 0, MatchStatus: '1' }] }),
    getWebConfig: async () => ({ constraints: { GamedayId: 3 } }),
    getUserTeam: async (_, round) => ({ mdid: round, userTeam: [round === 3 ? team : previous] }),
  };
  const read = () => readTeamState({ api, roster, race, target, editorReady: async () => true });
  const result = await read();
  assert.equal(result.transferAllowance, 1);
  assert.deepEqual(result.previous.drivers, drivers.slice(0, 5));
  team.team_info.userSubsleft = -3;
  await assert.rejects(read(), /transfer_allowance_mismatch/);
  previous.teamno = 2;
  await assert.rejects(read(), /unverified_team_matchday/);
});


test('retries delayed read-back without sending the save again', async () => {
  const { setup, writes, snap, proposal } = fixture();
  const waits = [];
  const wait = setup.wait;
  setup.wait = async (ms) => { waits.push(ms); await wait(ms); };
  let reads = 0;
  setup.game.readSaved = async () => ++reads < 5 ? snap.current : proposal.lineup;
  assert.equal((await runTeamManagement({ ...setup, dryRun: false })).status, 'verified');
  assert.equal(reads, 5);
  assert.deepEqual(waits, [1500, 5000, 15000, 30000]);
  assert.equal(writes.length, 1);
});
