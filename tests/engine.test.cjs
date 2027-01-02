'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const htmlPath = path.join(__dirname, '..', 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const match = html.match(/<script id="engine">([\s\S]*?)<\/script>/);
assert.ok(match, 'Engine script block must exist in index.html');

const ctx = {};
vm.createContext(ctx);
vm.runInContext(match[1], ctx);
const B = ctx.PocketBlitz;
assert.ok(B, 'PocketBlitz must be exposed on globalThis');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`PASS: ${name}`);
}

test('determinism: identical seed and config produce identical future', () => {
  const cfg = { map: 'PLAINS', doc: 'BLITZ', ai: 'MASTER', plan: 'NORTH', seed: 'TEST-DET' };
  const s1 = B.scenario(cfg);
  const s2 = B.scenario(cfg);
  for (let i = 0; i < 60 && !s1.finished; i++) {
    B.step(s1);
    B.step(s2);
  }
  assert.equal(B.serialize(s1), B.serialize(s2));
});

test('entrenchment: builds while stationary and supplied, boosts defense, reduced by SPG, resets on move', () => {
  const s = B.scenario({ map: 'PLAINS', doc: 'BLITZ', ai: 'NORMAL', plan: 'BALANCED', seed: 'ENTRENCH1' });
  const inf = s.units.find(u => u.team === 'ALLY' && u.type === 'INF' && u.group === 'HQ');
  assert.ok(inf, 'HQ infantry should exist');
  const baseDef = B.defensePower(s, inf, false);

  for (let i = 0; i < 24; i++) B.step(s, { ai: false });
  assert.ok(inf.entrench > 80, `Expected high entrenchment after 24h stationary, got ${inf.entrench}`);

  const entrenchedDef = B.defensePower(s, inf, false);
  const vsSpgDef = B.defensePower(s, inf, true);
  assert.ok(entrenchedDef > baseDef * 1.15, 'Entrenchment should boost defense power');
  assert.ok(vsSpgDef < entrenchedDef, 'SPG siege should reduce entrenchment + terrain defense');

  // Moving resets entrenchment
  const nb = B.neighbors(s, s.cells[B.loc(inf)]).find(h => B.pass(h) && !B.unitAt(s, h));
  assert.ok(nb, 'Free neighbor should exist');
  B.order(s, inf.id, nb.id);
  for (let i = 0; i < 45 && B.loc(inf) !== nb.id; i++) B.step(s, { ai: false });
  assert.equal(B.loc(inf), nb.id, 'Unit should have moved');
  assert.equal(inf.entrench, 0, 'Entrenchment should reset upon moving');
});

test('airdropSupply: restores supply to isolated unit and adjacent allies for 24h without creating land supply', () => {
  const s = B.scenario({ map: 'PLAINS', doc: 'BLITZ', ai: 'NORMAL', plan: 'BALANCED', seed: 'AIRDROP1' });
  const u = s.units.find(x => x.team === 'ALLY' && x.group === 'NORTH');
  assert.ok(u);

  // Isolate the unit by making all surrounding cells neutral
  const h = s.cells[B.loc(u)];
  for (const nb of B.neighbors(s, h)) {
    if (!nb.capitalFor) nb.owner = null;
  }
  B.refreshSupply(s, false);
  assert.equal(u.supplied, false, 'Unit should be unsupplied when isolated');
  assert.equal(h.supply.ALLY, false, 'Cell should not have land supply');

  const cpBefore = s.cp.ALLY;
  const res = B.airdropSupply(s, u.id, 'ALLY');
  assert.equal(res.ok, true, 'Airdrop should succeed');
  assert.equal(s.cp.ALLY, cpBefore - B.costs(s).airdrop, 'CP should be deducted');
  assert.equal(u.airdrop, B.AIRDROP_HOURS, 'Airdrop duration should be 24h');
  assert.equal(u.supplied, true, 'Unit should now be supplied via airdrop');
  assert.equal(h.supply.ALLY, false, 'Land supply on cell must remain false');

  // Cannot double-drop immediately while airdrop >= 18
  const dup = B.airdropSupply(s, u.id, 'ALLY');
  assert.equal(dup.ok, false, 'Duplicate airdrop on already supplied unit should be rejected');

  // After 24 ticks, airdrop expires and unit becomes unsupplied again (if still isolated)
  for (const x of s.units) B.halt(s, x.id);
  for (let i = 0; i < 24; i++) B.step(s, { ai: false });
  assert.equal(u.airdrop, 0, 'Airdrop timer should expire after 24h');
  assert.equal(u.supplied, false, 'Unit should lose supply after airdrop expires');
});

test('history: records snapshots at tick 0 and every 12 ticks', () => {
  const s = B.scenario({ map: 'FOREST', doc: 'INFILTRATION', ai: 'NORMAL', plan: 'SOUTH', seed: 'HIST1' });
  assert.equal(s.history.length, 1);
  assert.equal(s.history[0].tick, 0);
  for (let i = 0; i < 36 && !s.finished; i++) B.step(s);
  assert.ok(s.history.length >= 4, `Expected >=4 history points at 36h, got ${s.history.length}`);
  assert.equal(s.history.at(-1).tick, 36);
});

test('save/restore: v7 roundtrip and backward compatibility with v6 save data', () => {
  const s = B.scenario({ map: 'CORRIDOR', doc: 'FIREPOWER', ai: 'MASTER', plan: 'BALANCED', seed: 'SAVE1' });
  for (let i = 0; i < 24 && !s.finished; i++) B.step(s);
  const rawV7 = B.serialize(s);
  const restoredV7 = B.restore(rawV7);
  assert.equal(B.serialize(restoredV7), rawV7, 'v7 roundtrip must be lossless');

  // Simulate a v6 save (version: 6, no entrench/airdrop/history)
  const v6Obj = JSON.parse(rawV7);
  v6Obj.version = 6;
  delete v6Obj.history;
  for (const u of v6Obj.units) {
    delete u.entrench;
    delete u.airdrop;
  }
  const restoredV6 = B.restore(JSON.stringify(v6Obj));
  assert.equal(restoredV6.tick, s.tick);
  assert.ok(restoredV6.units.every(u => u.entrench === 0 && u.airdrop === 0));
  assert.ok(Array.isArray(restoredV6.history) && restoredV6.history.length >= 1);
});

test('manpower conservation invariant holds across 120 ticks of Master AI playout', () => {
  const s = B.scenario({ map: 'PLAINS', doc: 'BLITZ', ai: 'MASTER', plan: 'BALANCED', seed: 'CONSERVE1' });
  for (let i = 0; i < 120 && !s.finished; i++) B.step(s);
  for (const team of B.TEAMS) {
    const alive = s.units.filter(u => u.team === team).reduce((n, u) => n + B.U[u.type].men * u.str / 100, 0);
    const diff = Math.abs((alive + s.loss[team]) - s.received[team]);
    assert.ok(diff < 1, `Manpower conservation failed for ${team}: alive(${alive}) + loss(${s.loss[team]}) != received(${s.received[team]})`);
  }
  const enemyKpi = s.kpi.combat + s.kpi.pocket;
  assert.ok(Math.abs(enemyKpi - s.loss.ENEMY) < 1, 'Enemy KPI total must equal enemy loss');
});

test('dailyConfig: deterministic per date, sequential dayNum, valid scenario config', () => {
  const d1 = B.dailyConfig('2026-12-30');
  const d1Again = B.dailyConfig('2026-12-30');
  const d2 = B.dailyConfig('2026-12-31');
  assert.deepEqual(d1, d1Again, 'Same date must produce identical daily config');
  assert.equal(d1.dayNum, 1);
  assert.equal(d2.dayNum, 2);
  assert.equal(d1.config.seed, 'DAILY-20261230');
  assert.ok(B.MAPS[d1.config.map], 'Daily map must be valid');
  assert.ok(B.DOCS[d1.config.doc], 'Daily doctrine must be valid');
  const s = B.scenario(d1.config);
  assert.equal(s.config.seed, 'DAILY-20261230');
});

test('report: returns military rank titles for victory, draw, defeat, and in-progress', () => {
  const s = B.scenario({ map: 'PLAINS', doc: 'BLITZ', ai: 'NORMAL', plan: 'BALANCED', seed: 'RANK1' });
  assert.equal(B.report(s).title, '指揮中');
  s.finished = true; s.winner = 'ALLY'; s.tick = 100; s.kpi.pocket = 50000; s.kpi.combat = 10000; s.loss.ALLY = 5000;
  const rS = B.report(s);
  assert.equal(rS.rank, 'S');
  assert.equal(rS.title, '元帥');
  s.winner = 'DRAW';
  assert.equal(B.report(s).title, '大尉');
  s.winner = 'ENEMY';
  assert.equal(B.report(s).title, '少尉');
});

test('tutorialScenario: deterministic, 1-order supply cut achieves encirclement victory and roundtrips save', () => {
  const s = B.tutorialScenario();
  const s2 = B.tutorialScenario();
  assert.equal(B.serialize(s), B.serialize(s2), 'tutorialScenario must be deterministic');
  assert.ok(s.units.every(u => u.supplied), 'All tutorial units must start supplied');
  const crit = B.criticalTiles(s, 'ENEMY').find(x => x.cell === s.config.tutorialTarget);
  assert.ok(crit && crit.count === 2, 'Tutorial target must be a 2-division enemy chokepoint');

  const arm = s.units.find(u => u.team === 'ALLY' && u.type === 'ARM');
  assert.ok(arm, 'Player ARM unit must exist');
  const res = B.order(s, arm.id, s.config.tutorialTarget);
  assert.ok(res.ok, 'Order to tutorial chokepoint must succeed');

  let sawCut = false;
  for (let i = 0; i < 90 && !s.finished; i++) {
    B.step(s);
    if (s.units.some(u => u.team === 'ENEMY' && !u.supplied)) sawCut = true;
  }
  assert.ok(sawCut, 'Enemy vanguard must lose supply after chokepoint capture');
  assert.ok(s.finished && s.winner === 'ALLY' && s.kpi.shattered >= 1, 'Tutorial must finish with ALLY encirclement victory');

  const raw = B.serialize(s);
  assert.equal(B.serialize(B.restore(raw)), raw, 'Tutorial save/restore must roundtrip');
});

test('commanderReact: emits deterministic panicked radio dialogue on supply cut, blitz, and encirclement kill', () => {
  const s = B.tutorialScenario();
  // Activating player blitz triggers shock radio reaction
  assert.equal(B.blitz(s, 'ALLY'), true);
  assert.ok(s.radio && s.radio.kind === 'ally_blitz' && s.radio.mood === 'shock', 'Blitz should trigger shock radio');
  assert.ok(s.events.some(e => e.type === 'radio' && e.text.includes('敵将「')), 'Radio event should be recorded');

  // Ordering ARM to tutorial chokepoint cuts 2 enemy units -> overrides lower-priority radio with pocket_multi (panic)
  const arm = s.units.find(u => u.team === 'ALLY' && u.type === 'ARM');
  B.order(s, arm.id, s.config.tutorialTarget);
  let sawMultiPanic = false, sawKillPanic = false;
  for (let i = 0; i < 90 && !s.finished; i++) {
    B.step(s);
    if (s.radio?.kind === 'pocket_multi' && s.radio.mood === 'panic') sawMultiPanic = true;
    if (s.radio?.kind === 'pocket_kill' && s.radio.mood === 'panic') sawKillPanic = true;
  }
  assert.ok(sawMultiPanic, 'Cutting 2+ enemy divisions must trigger pocket_multi panic radio');
  assert.ok(sawKillPanic, 'Destroying encircled enemy division must trigger pocket_kill panic radio');

  // Save compatibility when radio is missing (legacy v7/v6 saves)
  const obj = JSON.parse(B.serialize(s));
  delete obj.radio;
  const restored = B.restore(JSON.stringify(obj));
  assert.equal(restored.radio, null, 'Missing radio field in save must cleanly default to null');
});

test('applyBattlePlan: returns false safely in tutorial and succeeds for all plans in normal scenarios', () => {
  const tut = B.tutorialScenario();
  const before = B.serialize(tut);
  assert.equal(B.applyBattlePlan(tut, 'NORTH'), false, 'applyBattlePlan must return false on tutorial');
  assert.equal(B.applyBattlePlan(tut, 'BALANCED'), false, 'applyBattlePlan must return false on tutorial');
  assert.equal(B.applyBattlePlan(tut, 'SOUTH'), false, 'applyBattlePlan must return false on tutorial');
  assert.equal(B.serialize(tut), before, 'Tutorial state must remain completely untouched');

  const s = B.scenario({ map: 'PLAINS', doc: 'BLITZ', ai: 'GUIDED', plan: 'BALANCED', seed: 'PLAN-SAFE-1' });
  for (const plan of ['NORTH', 'BALANCED', 'SOUTH']) {
    assert.equal(B.applyBattlePlan(s, plan), true, `applyBattlePlan(${plan}) must succeed on normal scenario`);
    assert.equal(s.config.plan, plan);
  }
});

test('report.battlePts: deterministic, zero unless ALLY victory, rewards speed, KD, and encirclement', () => {
  const s = B.scenario({ map: 'PLAINS', doc: 'BLITZ', ai: 'NORMAL', plan: 'BALANCED', seed: 'PTS-TEST-1' });
  assert.equal(B.report(s).battlePts, 0, 'Unfinished battle must have 0 battlePts');
  s.finished = true; s.winner = 'ENEMY'; s.tick = 150; s.kpi.combat = 20000; s.kpi.pocket = 10000; s.loss.ALLY = 30000;
  assert.equal(B.report(s).battlePts, 0, 'Defeat must have 0 battlePts');
  s.winner = 'DRAW';
  assert.equal(B.report(s).battlePts, 0, 'Draw must have 0 battlePts');

  s.winner = 'ALLY'; s.tick = 260; s.kpi.combat = 40000; s.kpi.pocket = 10000; s.kpi.maxPocket = 5000; s.loss.ALLY = 20000;
  const slow = B.report(s).battlePts;
  s.tick = 120;
  const fast = B.report(s).battlePts;
  assert.ok(fast > slow, 'Faster victory must score strictly higher battlePts');

  s.kpi.combat = 10000; s.kpi.pocket = 40000; s.kpi.maxPocket = 25000;
  const highPocket = B.report(s).battlePts;
  assert.ok(highPocket > fast, 'Higher encirclement ratio and maxPocket must score strictly higher battlePts');

  s.loss.ALLY = 5000;
  const lowLoss = B.report(s).battlePts;
  assert.ok(lowLoss > highPocket, 'Lower casualties must score strictly higher battlePts');
  assert.equal(B.report(s).battlePts, lowLoss, 'battlePts must be deterministic');
});

console.log(`\nAll ${passed} tests passed.`);

