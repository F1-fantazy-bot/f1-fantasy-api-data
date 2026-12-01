const MINUTE = 60_000;

class TeamJobError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function requireState(condition, code) {
  if (!condition) throw new TeamJobError(code);
}

function startOf(session) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(session?.date) ||
      !/^\d{2}:\d{2}:\d{2}Z$/.test(session?.time)) return NaN;
  const time = Date.parse(`${session.date}T${session.time}`);
  return Number.isFinite(time) &&
    new Date(time).toISOString().slice(0, 10) === session.date ? time : NaN;
}

function selectRace(document, now) {
  const mr = document?.MRData;
  const table = mr?.RaceTable;
  const year = new Date(now).getUTCFullYear();
  const races = table?.Races;
  requireState(table?.season === String(year) && Array.isArray(races) && races.length &&
    String(races.length) === mr.total && mr.offset === '0' &&
    Number(mr.limit) >= races.length && Number.isFinite(Date.parse(document.fetchedAt)),
  'invalid_calendar');
  const rounds = new Set(races.map((_, index) => String(index + 1)));
  requireState(races.every((race) => race?.season === String(year) && rounds.delete(race.round) &&
    Number.isFinite(startOf(race))), 'invalid_calendar');
  const race = [...races].sort((a, b) => startOf(a) - startOf(b)).find((entry) => startOf(entry) > now);
  if (!race) return null;
  const sprintQualifying = race.SprintQualifying ?? race.SprintShootout;
  const sprint = Boolean(race.Sprint || sprintQualifying);
  const qualifying = startOf(race.Qualifying);
  const lock = sprint ? Math.min(qualifying, startOf(sprintQualifying)) : qualifying;
  requireState(Number.isFinite(lock) && lock < startOf(race), 'unknown_team_lock');
  return { season: year, round: Number(race.round), name: race.raceName,
    sprint, lockAt: new Date(lock).toISOString(), lock };
}

function validLineup(lineup, boostRequired = true) {
  if (!Array.isArray(lineup?.drivers) || lineup.drivers.length !== 5 ||
      !Array.isArray(lineup.constructors) || lineup.constructors.length !== 2) return false;
  const players = [...lineup.drivers, ...lineup.constructors];
  return new Set(players).size === 7 && players.every((id) => typeof id === 'string' && /^\d{1,15}$/.test(id)) &&
    (!boostRequired || lineup.drivers.includes(lineup.boost));
}

function lineupKey({ drivers, constructors, boost }) {
  return JSON.stringify([[...drivers].sort(), [...constructors].sort(), boost]);
}

function changesFrom(previous, lineup) {
  return lineup.drivers.filter((id) => !previous.drivers.includes(id)).length +
    lineup.constructors.filter((id) => !previous.constructors.includes(id)).length;
}

function verifyState(state, target, race) {
  requireState(state?.account === target.account && state.teamNo === target.teamNo &&
    state.round === race.round && state.season === race.season && state.lockAt === race.lockAt,
  'account_team_or_race_mismatch');
  requireState(state.editable === true && state.chipActive === false, 'team_locked_or_chip_active');
  requireState(validLineup(state.current) && validLineup(state.previous, false) &&
    Number.isFinite(state.budget) && Number.isInteger(state.transferAllowance), 'unknown_team_state');
}

function sameState(a, b) {
  return lineupKey(a.current) === lineupKey(b.current) &&
    lineupKey(a.previous) === lineupKey(b.previous) &&
    a.budget === b.budget && a.transferAllowance === b.transferAllowance;
}

function verifyProposal(proposal, state, dryRun) {
  requireState(proposal?.preview === dryRun && proposal.season === state.season && proposal.round === state.round &&
    proposal.lockAt === state.lockAt && proposal.budget === state.budget &&
    validLineup(proposal.lineup) && Number.isFinite(proposal.projectedPoints) &&
    Number.isFinite(proposal.totalPrice) && proposal.totalPrice > 0 &&
    proposal.totalPrice <= proposal.budget, 'invalid_recommendation');
  const transfers = changesFrom(state.previous, proposal.lineup);
  requireState(proposal.transfers === transfers &&
    proposal.penalty === Math.max(0, transfers - state.transferAllowance) * 10, 'penalty_mismatch');
}

async function runTeamManagement({
  target, storage, game, recommend, clock = Date.now, wait, scheduled = false, dryRun = true,
}) {
  const race = selectRace(await storage.calendar(), clock());
  if (!race) return { status: 'skipped', reason: 'off_season' };
  const timeLeft = () => race.lock - clock();
  const cutoff = 2 * MINUTE;
  if (timeLeft() <= cutoff || (scheduled && timeLeft() > 15 * MINUTE)) {
    return { status: 'skipped', reason: 'outside_run_window', race: race.name };
  }

  async function execute(journal) {
    const key = `${race.season}:${race.round}`;
    const prior = await journal.read(key);
    if (prior?.status === 'verified') return { status: 'already_verified', race: race.name };
    requireState(prior?.status !== 'submitted' && prior?.status !== 'uncertain', 'previous_save_requires_reconciliation');
    await game.open(race, target);
    if (scheduled && timeLeft() > 10 * MINUTE) {
      await wait(timeLeft() - 10 * MINUTE);
    }
    requireState(timeLeft() > cutoff, 'deadline_cutoff');
    const before = await game.state(race, target);
    verifyState(before, target, race);
    const proposal = await recommend(before, { preview: dryRun });
    verifyProposal(proposal, before, dryRun);
    if (lineupKey(before.current) === lineupKey(proposal.lineup)) {
      return { status: 'no_change', race: race.name, proposal };
    }

    const draft = await game.stage(proposal, before);
    const expectedDraft = {
      lineup: proposal.lineup,
      penalty: proposal.penalty,
      transfers: proposal.transfers,
      remaining: Math.round((proposal.budget - proposal.totalPrice) * 100) / 100,
    };
    requireState(validLineup(draft.lineup) && lineupKey(draft.lineup) === lineupKey(expectedDraft.lineup) &&
      draft.penalty === expectedDraft.penalty && draft.transfers === expectedDraft.transfers &&
      draft.remaining === expectedDraft.remaining, 'confirmation_does_not_match');
    const current = await game.state(race, target);
    verifyState(current, target, race);
    requireState(sameState(current, before) && timeLeft() > cutoff, 'team_changed_or_cutoff');

    const report = { race: race.name, proposal, changes: draft.changes };
    if (dryRun) return { status: 'preview', ...report };

    const attempt = { at: new Date(clock()).toISOString(), from: before.current, to: proposal.lineup };
    await journal.write(key, { ...attempt, status: 'submitted' });
    // A delayed journal write could cross the cutoff.
    if (timeLeft() <= cutoff) {
      await journal.write(key, { ...attempt, status: 'cutoff' });
      throw new TeamJobError('deadline_cutoff');
    }

    try {
      await game.save({ notAfter: race.lock - cutoff });
    } catch {
      // A response failure can occur after the game has committed the edit.
    }

    // F1 can return the previous lineup immediately after confirming. Retry
    // reads only and leave the submission record in place until verified.
    let verified = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await wait(1500);
      const saved = await game.readSaved(race, target).catch(() => null);
      verified = validLineup(saved) && lineupKey(saved) === lineupKey(proposal.lineup);
      if (verified) break;
    }
    await journal.write(key, { ...attempt, status: verified ? 'verified' : 'uncertain' });
    requireState(verified, 'save_requires_reconciliation');
    return { status: 'verified', ...report };
  }

  return dryRun ? execute({ read: async () => null }) : storage.withJournal(target, execute);
}

module.exports = { TeamJobError, requireState, selectRace, validLineup, lineupKey,
  changesFrom, runTeamManagement };
