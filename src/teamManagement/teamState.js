const { createHash } = require('node:crypto');
const { isValidTeamMetadata, isValidTeamState } = require('../weeklyState');
const { requireState, validLineup, changesFrom } = require('./run');

function fingerprint(socialId) {
  const id = String(socialId ?? '');
  requireState(/^\d+$/.test(id), 'unverified_fantasy_account');
  return createHash('sha256').update(id).digest('hex');
}

function normalizedTeamName(value) {
  if (typeof value !== 'string') return '';
  try {
    return decodeURIComponent(value).trim();
  } catch {
    return value.trim();
  }
}

function matchesTeamName(actual, expected) {
  return Boolean(normalizedTeamName(expected)) && normalizedTeamName(actual) === normalizedTeamName(expected);
}

function readLineup(data, playerCatalog) {
  const team = data?.userTeam?.[0];
  const players = team?.playerid || [];
  const ids = players.map((player) => String(player.id));
  requireState(ids.every((id) => playerCatalog.has(id)), 'unverified_player_identity');
  const roster = {
    drivers: ids.filter((id) => playerCatalog.get(id).kind === 'driver'),
    constructors: ids.filter((id) => playerCatalog.get(id).kind === 'constructor'),
    boost: String(team?.capplayerid || players.find((player) => Number(player.iscaptain) === 1)?.id || ''),
  };
  requireState(validLineup(roster), 'unverified_team_lineup');
  return roster;
}

function officialFixture(schedule, race) {
  const list = (schedule?.Data || schedule)?.fixtures;
  const matches = list?.filter((item) => Number(item.GamedayId) === race.round &&
    ['Qualifying', 'Sprint Qualifying'].includes(item.SessionType));
  const starts = matches?.map((item) => Date.parse(item.SessionStartDateISO8601));
  requireState(matches?.length === (race.sprint ? 2 : 1) &&
    matches.some((item) => item.SessionType === 'Qualifying') &&
    new Set(matches.map((item) => item.SessionType)).size === matches.length &&
    Math.min(...starts) === race.lock, 'official_deadline_mismatch');
  const fixture = matches[starts.indexOf(race.lock)];
  requireState(fixture.IsPostponed === 0 && fixture.IsLive === 0 &&
    ['0', '1'].includes(fixture.MatchStatus), 'official_deadline_mismatch');
  return fixture;
}

function totalTransferAllowance(current, previous, initial, actual, fixture) {
  const used = changesFrom(initial, actual);
  requireState(Number(current.usersubs) === used, 'net_transfers_mismatch');
  const left = current.team_info?.userSubsleft ?? current.usersubsleft;
  requireState(Number.isInteger(left), 'unknown_transfer_allowance');
  if (left !== 0) {
    const total = used + left;
    requireState(total >= 0, 'transfer_allowance_mismatch');
    return total;
  }

  const { SubstitutionsAllowed: base, MaxSubstitutionsCF: maxCarry } = fixture;
  const previousLeft = previous?.team_info?.userSubsleft ?? previous?.usersubsleft;
  // A temporary chip or a first-team week makes the previous counter an invalid carry source.
  requireState(previous && (previous.boosterid === null || previous.boosterid === 0) &&
    Number(previous.fttourgdid) !== Number(fixture.GamedayId) - 1 &&
    Number.isInteger(base) && base >= 0 && Number.isInteger(maxCarry) && maxCarry >= 0 &&
    Number.isInteger(previousLeft), 'unknown_transfer_carry');
  const total = base + Math.min(Math.max(0, previousLeft), maxCarry);
  requireState(used >= total, 'transfer_allowance_mismatch');
  return total;
}

async function readTeamState({ api, roster, race, target, editorReady }) {
  const account = fingerprint(api.getSession()?.SocialId);
  requireState(account === target.account, 'unverified_fantasy_account');
  const [schedule, config, current, previous] = await Promise.all([
    api.getRaceSchedule({ fresh: true }), api.getWebConfig({ fresh: true }),
    api.getUserTeam(target.teamNo, race.round, { fresh: true }), api.getUserTeam(target.teamNo, race.round - 1),
  ]);
  const matchday = (config?.Data || config)?.constraints?.GamedayId;
  requireState(Number(matchday) === race.round &&
    isValidTeamState(current, race.round, target.teamNo) &&
    isValidTeamMetadata(previous, race.round - 1, target.teamNo), 'unverified_team_matchday');
  const fixture = officialFixture(schedule, race);
  const team = current.userTeam[0];
  const previousTeam = previous.userTeam[0];
  requireState(matchesTeamName(team.teamname, target.teamName) &&
    (team.boosterid === null || team.boosterid === 0), 'team_name_mismatch_or_active_chip');
  const lineup = readLineup(current, roster);
  // F1 exposes the baseline used for the current race, which also handles
  // lineups restored by the game following earlier temporary chips.
  const baselineIds = Array.isArray(team.gd_initial_team) ? team.gd_initial_team.map(String) : [];
  const earlierRoster = baselineIds.every((id) => roster.has(id)) ? roster : null;
  requireState(earlierRoster, 'unverified_previous_roster');
  const initial = {
    drivers: baselineIds.filter((id) => earlierRoster.get(id).kind === 'driver'),
    constructors: baselineIds.filter((id) => earlierRoster.get(id).kind === 'constructor'),
  };
  requireState(validLineup(initial, false), 'unverified_previous_roster');
  const transferAllowance = totalTransferAllowance(team, previousTeam, initial, lineup, fixture);
  requireState(await editorReady(), 'team_locked_or_editor_unavailable');
  return { account, teamNo: target.teamNo, season: race.season, round: race.round,
    lockAt: race.lockAt, editable: true, chipActive: false, current: lineup, previous: initial,
    transferAllowance, budget: team.team_info?.maxTeambal };
}

module.exports = { fingerprint, matchesTeamName, readLineup, officialFixture, readTeamState };
