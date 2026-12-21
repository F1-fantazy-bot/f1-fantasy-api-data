const test = require('node:test');
const assert = require('node:assert/strict');

function _actions(template) {
  return template.resources[0].properties.definition.actions.Try.actions;
}

const weekly = _actions(require('../infra/scheduler/azuredeploy.json'));
const locked = _actions(require('../infra/scheduler-locked/azuredeploy.json'));
const management = _actions(require('../infra/team-management/scheduler.json'));

test('all Fantasy schedulers validate the same calendar before checking the year', () => {
  const race =
    weekly.Parse_Calendar.inputs.schema.properties.MRData.properties.RaceTable
      .properties.Races.items;
  assert.ok(race.required.includes('date'));
  assert.ok(!race.required.includes('time'));
  assert.ok(race.properties.time.type.includes('null'));
  for (const actions of [locked, management]) {
    for (const name of [
      'Parse_Calendar',
      'Select_Rounds',
      'Find_Invalid_Races',
      'Validate_Calendar',
      'Skip_Other_Season',
    ]) {
      assert.deepEqual(actions[name], weekly[name], name);
    }
  }
  assert.deepEqual(weekly.Skip_Other_Season.runAfter, {
    Validate_Calendar: ['Succeeded'],
  });
  assert.equal(
    weekly.Skip_Other_Season.actions.End_Season_Check.inputs.runStatus,
    'Succeeded',
  );
});

test('every scheduling decision depends on the season check', () => {
  for (const action of [
    weekly.Ordered_Races,
    locked.Find_Active_Rounds,
    management.Map_Lock_Sessions,
  ]) {
    assert.deepEqual(action.runAfter, { Skip_Other_Season: ['Succeeded'] });
  }
  assert.deepEqual(weekly.In_Season.runAfter, {
    Season_Opens: ['Succeeded'],
    Season_Closes: ['Succeeded'],
  });
  assert.equal(weekly.Trigger_Runner, undefined);
  assert.equal(weekly.In_Season.actions.Trigger_Runner.inputs.method, 'POST');
});
