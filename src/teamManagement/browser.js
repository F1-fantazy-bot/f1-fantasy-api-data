const { getMatchdayRoster } = require('../rosterService');
const { isValidTeamState } = require('../weeklyState');
const { readTeamState, readLineup, fingerprint, matchesTeamName } = require('./teamState');
const { requireState } = require('./run');

const SITE = 'https://fantasy.formula1.com';
const SAVE_PATH = '/services/user/gameplay/transferteam';
const WAIT = { timeout: 6500 };
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function parseConfirmation(text) {
  const free = /Free Transfers Made\s+(\d+)\s+of\s+\d+/i.exec(text);
  const paid = /Additional Transfers Made\s+(\d+)\s*\(\s*-?(\d+)\s+pts?\s*\)/i.exec(text);
  const budget = /Remaining Cost Cap\s+\$(\d+(?:\.\d+)?)M/i.exec(text);
  const noChip = /Chip Activated\s+None\b/i.test(text);
  requireState(free && paid && budget && noChip, 'unverified_confirmation_summary');
  return { transfers: Number(free[1]) + Number(paid[1]),
    penalty: Number(paid[2]), remaining: Number(budget[1]) };
}

async function clickOnly(locator, code) {
  await locator.waitFor(WAIT);
  requireState(await locator.count() === 1 && await locator.isEnabled(), code);
  await locator.click(WAIT);
}

function matchesSubmission(body, expected) {
  if (!expected || !Array.isArray(body?.playerId) || body.playerId.length !== 7 ||
      ![0, '0', false, 'false'].includes(body.isWildCard)) return false;
  const ids = [...expected.lineup.drivers, ...expected.lineup.constructors].sort();
  return Number(body.gamedayId) === expected.round && Number(body.teamNumber) === expected.teamNo &&
    String(body.captainPlayerid) === expected.lineup.boost &&
    JSON.stringify(body.playerId.map(String).sort()) === JSON.stringify(ids);
}

function createTeamBrowser({ api, dryRun, rosterReader = getMatchdayRoster }) {
  let page;
  let roster;
  let confirmation;
  let permitSaveUntil = 0;
  let sent = false;
  let unexpectedWrite = false;
  let expectedSubmission;

  const formation = () => page.locator('.si-formation__container');
  const player = (id, scope = page, boost = false) => {
    const teamClass = disambiguatingTeamClass(id);
    const selector = '.si-player__box' + (teamClass ? `.${teamClass}` : '') + (boost ? '.si-turbo' : '');
    return scope.locator(selector).filter({ has: page.getByRole('img', { name: imageName(id) }) });
  };
  const continueButton = () => page.getByRole('button', { name: 'Continue', exact: true });
  const editorUrl = ({ teamNo }) => `${SITE}/en/my-team/${teamNo}`;
  function nameFor(id) {
    const name = roster.get(id)?.name;
    requireState(name, 'unverified_player_name');
    return name;
  }
  function disambiguatingTeamClass(id) {
    const name = nameFor(id);
    const matching = [...roster.values()].filter((entry) => entry.name === name);
    if (matching.length === 1) return null;
    const teamId = roster.get(id).teamId;
    requireState(/^\d+$/.test(teamId || '') &&
      matching.filter((entry) => entry.teamId === teamId).length === 1, 'ambiguous_player_name');
    return `si-team__${teamId}`;
  }

  function imageName(id) {
    const name = nameFor(id);
    const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const shortDriver = roster.get(id).kind === 'driver' && /^([A-Z])\. (.+)$/u.exec(name);
    return shortDriver
      ? new RegExp(`^${shortDriver[1]}(?:[\\p{L}'’-]+|\\.)?\\s+${escape(shortDriver[2])}$`, 'iu')
      : new RegExp(`^${escape(name)}$`, 'iu');
  }

  async function assertDraft(lineup, source = 'proposed') {
    const ids = [...lineup.drivers, ...lineup.constructors];
    const formationPlayers = await formation().locator('.si-player__box .si-player__card-thumbnail img[alt]').count();
    const matches = await Promise.all(ids.map((id) => player(id, formation()).count()));
    requireState(formationPlayers === ids.length && matches.every((count) => count === 1), 'draft_lineup_mismatch');
    const boost = player(lineup.boost, formation(), true);
    await boost.waitFor(WAIT).catch(() => {});
    requireState(await boost.count() === 1, `${source}_boost_mismatch`);
    return lineup;
  }

  return {
    async open(race, target) {
      const session = await api.init();
      requireState(fingerprint(session.SocialId) === target.account, 'unverified_fantasy_account');
      page = api.getAuthenticatedPage();
      await page.routeWebSocket('**/*', (ws) => ws.close());
      await page.route('**/*', async (route) => {
        const request = route.request();
        if (SAFE_METHODS.has(request.method())) return route.continue();
        const url = new URL(request.url());
        if (Date.now() < permitSaveUntil && !sent && !dryRun && request.method() === 'POST' &&
            url.origin === SITE && url.pathname === SAVE_PATH && !url.search) {
          try {
            if (matchesSubmission(request.postDataJSON(), expectedSubmission)) {
              sent = true;
              return route.continue();
            }
          } catch {
            // Unreadable payloads are never sent.
          }
        }
        // Block beacons and unknown writes throughout editing.
        if (url.origin === SITE && url.pathname.startsWith('/services/user/gameplay/')) {
          unexpectedWrite = true;
        }
        return route.abort();
      });
      roster = await rosterReader(race.round);
      await page.goto(editorUrl(target), { waitUntil: 'domcontentloaded', timeout: 15_000 });
      await continueButton().waitFor(WAIT);
      const banner = page.locator('.si-popup__wrap--announcement').getByRole('button', { name: 'Cancel', exact: true });
      if (await banner.isVisible()) await banner.click(WAIT);
    },

    async state(race, target) {
      return readTeamState({ api, roster, race, target,
        editorReady: async () => page.url() === editorUrl(target) && await continueButton().isVisible() && await formation().isVisible(),
      });
    },

    async stage(proposal, state) {
      await assertDraft(state.current, 'current');
      const changes = {};
      for (const [kind, label] of [['drivers', 'Drivers'], ['constructors', 'Constructors']]) {
        const removed = state.current[kind].filter((id) => !proposal.lineup[kind].includes(id));
        const added = proposal.lineup[kind].filter((id) => !state.current[kind].includes(id));
        changes[kind] = { removed: removed.map(nameFor), added: added.map(nameFor) };
        if (!removed.length) continue;
        for (const id of removed) {
          await clickOnly(player(id, formation()).locator('.si-player__card-cta button'), 'remove_control_unavailable');
        }
        if (kind === 'constructors') {
          await clickOnly(page.getByRole('link', { name: label, exact: true }), 'player_category_unavailable');
        }
        for (const id of added) {
          await clickOnly(player(id).locator('.si-player__card-cta button'), 'add_control_unavailable');
        }
      }
      changes.boost = nameFor(proposal.lineup.boost);
      const desiredBoost = player(proposal.lineup.boost, formation());
      if (!await desiredBoost.evaluate((node) => node.classList.contains('si-turbo'))) {
        await selectBoost(desiredBoost, page);
      }
      const lineup = await assertDraft(proposal.lineup);
      expectedSubmission = { lineup, round: state.round, teamNo: state.teamNo };
      await clickOnly(continueButton(), 'continue_unavailable');
      confirmation = page.locator('.si-popup__container').filter({
        has: page.getByRole('button', { name: 'Confirm Changes', exact: true }),
      });
      await confirmation.waitFor(WAIT);
      requireState(!unexpectedWrite, 'unexpected_write_during_staging');
      return { lineup, changes, ...parseConfirmation(await confirmation.innerText(WAIT)) };
    },

    async save({ notAfter }) {
      requireState(!dryRun && expectedSubmission && !unexpectedWrite, 'save_not_authorized');
      permitSaveUntil = notAfter;
      try {
        const response = page.waitForResponse((result) => {
          const url = new URL(result.url());
          return url.origin === SITE && url.pathname === SAVE_PATH && result.request().method() === 'POST';
        }, { timeout: 8000 }).catch(() => {});
        await clickOnly(confirmation.getByRole('button', { name: 'Confirm Changes', exact: true }),
          'confirm_unavailable');
        await response;
        requireState(sent, 'verified_save_request_missing');
      } finally {
        permitSaveUntil = 0;
      }
    },

    async readSaved(race, target) {
      requireState(fingerprint(api.getSession()?.SocialId) === target.account, 'unverified_fantasy_account');
      await page.goto(editorUrl(target), { waitUntil: 'domcontentloaded', timeout: 15_000 });
      const data = await api.getUserTeam(target.teamNo, race.round, { fresh: true });
      requireState(isValidTeamState(data, race.round, target.teamNo) &&
        matchesTeamName(data?.userTeam?.[0]?.teamname, target.teamName), 'unverified_saved_team');
      const lineup = readLineup(data, roster);
      await formation().locator('.si-player__box.si-turbo').waitFor(WAIT);
      await assertDraft(lineup);
      return lineup;
    },
  };
}

async function selectBoost(driver, page) {
  await clickOnly(driver.locator('.si-player__card-thumbnail'), 'boost_driver_unavailable');
  await clickOnly(page.getByRole('button', { name: 'Add Boost', exact: true }),
    'boost_control_unavailable');
}

module.exports = { createTeamBrowser, parseConfirmation, matchesSubmission };
