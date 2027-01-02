'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');

// Load engine PocketBlitz to cross-verify battlePts & dailyConfig parity
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const m = html.match(/<!-- ENGINE_START -->\s*<script id="engine">([\s\S]*?)<\/script>\s*<!-- ENGINE_END -->/);
assert.ok(m, 'Engine script block not found');
const sandbox = { Math, Number, String, Array, Object, Set, Map, JSON, Date, Infinity, NaN, isFinite, parseInt };
vm.createContext(sandbox);
vm.runInContext(m[1], sandbox);
const B = sandbox.PocketBlitz;

// Minimal SQLite mock matching Cloudflare Durable Object ctx.storage.sql
function makeMockCtx() {
  const db = new DatabaseSync(':memory:');
  return {
    storage: {
      sql: {
        exec(sql, ...params) {
          const trimmed = sql.trim();
          const hasMultiple = trimmed.includes(';') && trimmed.split(';').filter((s) => s.trim()).length > 1;
          if (hasMultiple && params.length === 0) {
            db.exec(sql);
            return { toArray: () => [], one: () => { throw new Error('no rows'); } };
          }
          const stmt = db.prepare(sql);
          if (/^\s*SELECT\b/i.test(trimmed)) {
            const rows = stmt.all(...params);
            return { toArray: () => rows, one: () => rows[0] };
          }
          stmt.run(...params);
          return { toArray: () => [], one: () => { throw new Error('no rows'); } };
        },
      },
    },
  };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`PASS: ${name}`);
  passed++;
}

(async () => {
  const workerMod = await import('../worker.js');
  const { LeaderboardDO, computeScore, sanitizeCallsign, dailyConfigServer } = workerMod;

  await test('dailyConfig parity between engine and worker', () => {
    for (const dt of ['2026-12-30', '2027-01-01', '2027-01-02', '2027-03-15']) {
      assert.deepEqual(dailyConfigServer(dt), JSON.parse(JSON.stringify(B.dailyConfig(dt))), `Mismatch on ${dt}`);
    }
  });

  await test('computeScore battlePts matches engine report() exactly', () => {
    const s = B.scenario({ map: 'PLAINS', doc: 'BLITZ', ai: 'NORMAL', plan: 'BALANCED', seed: 'PARITY-1' });
    s.finished = true;
    s.winner = 'ALLY';
    s.tick = 144;
    s.kpi.combat = 32000;
    s.kpi.pocket = 48000;
    s.kpi.maxPocket = 24000;
    s.loss.ALLY = 9500;
    const eng = B.report(s);
    const srv = computeScore({
      hours: s.tick,
      combatMen: s.kpi.combat,
      pocketMen: s.kpi.pocket,
      maxPocket: s.kpi.maxPocket,
      loss: s.loss.ALLY,
    });
    assert.equal(srv.battlePts, eng.battlePts);
    assert.equal(srv.score, eng.score);
    assert.equal(srv.rank, eng.rank);
  });

  await test('sanitizeCallsign strips HTML/control chars, blocks URLs/emails, caps length', () => {
    assert.equal(sanitizeCallsign('<script>alert(1)</script>'), 'scriptalert(1)/script'.slice(0, 12));
    assert.equal(sanitizeCallsign('https://example.com'), '指揮官');
    assert.equal(sanitizeCallsign('user@example.jp'), '指揮官');
    assert.equal(sanitizeCallsign('09012345678'), '指揮官');
    assert.equal(sanitizeCallsign('   \u200b  '), '名無しの指揮官');
    assert.equal(sanitizeCallsign('黒豹コマンドー参上テスト長い名前'), '黒豹コマンドー参上テスト');
  });

  const ctx = makeMockCtx();
  const doInst = new LeaderboardDO(ctx, {});

  async function req(method, urlPath, body) {
    const init = { method, headers: {} };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await doInst.fetch(new Request('https://example.test' + urlPath, init));
    return { status: res.status, data: await res.json() };
  }

  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  const daily = dailyConfigServer(today);
  const tokA = 'aaaaaaaaaaaaaaaa1111111111111111';
  const tokB = 'bbbbbbbbbbbbbbbb2222222222222222';
  const tokC = 'cccccccccccccccc3333333333333333';

  await test('POST upserts DAILY, MODE, and SEED boards and ignores client-tampered battlePts', async () => {
    const r = await req('POST', '/api/leaderboard', {
      clientToken: tokA,
      callsign: '疾風司令',
      seed: daily.config.seed,
      map: daily.config.map,
      ai: daily.config.ai,
      doc: daily.config.doc,
      hours: 180,
      combatMen: 30000,
      pocketMen: 30000,
      maxPocket: 15000,
      loss: 10000,
      battlePts: 999999, // must be ignored!
      score: 999,
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
    assert.equal(r.data.board, `DAILY:${today}`);
    assert.ok(r.data.submitted.battlePts < 4000, 'Tampered battlePts must be ignored');
    assert.equal(r.data.total, 1);
    assert.equal(r.data.me.rankNum, 1);
    assert.equal(r.data.improved, true);
    assert.equal(r.data.seedSummary.myRank, 1);
    assert.equal(r.data.modeSummary.myRank, 1);
    assert.equal(r.data.entries[0].isMe, true);
    assert.equal('player_hash' in r.data.entries[0], false, 'Raw hash must not be exposed');
  });

  await test('Tie-breaking, rank ordering, nextTarget, and personal best upsert', async () => {
    // Player B scores higher (faster + more pocket)
    const rB = await req('POST', '/api/leaderboard', {
      clientToken: tokB,
      callsign: '包囲王',
      seed: daily.config.seed,
      map: daily.config.map,
      ai: daily.config.ai,
      doc: daily.config.doc,
      hours: 120,
      combatMen: 20000,
      pocketMen: 55000,
      maxPocket: 30000,
      loss: 6000,
    });
    assert.equal(rB.status, 200);
    assert.equal(rB.data.me.rankNum, 1);
    assert.equal(rB.data.total, 2);

    // Player A checks GET -> rank 2 with nextTarget pointing to B
    const gA = await req('GET', `/api/leaderboard?board=${encodeURIComponent('DAILY:' + today)}&token=${tokA}`);
    assert.equal(gA.data.me.rankNum, 2);
    assert.ok(gA.data.me.nextTarget && gA.data.me.nextTarget.rankNum === 1);
    assert.equal(gA.data.me.nextTarget.callsign, '包囲王');
    assert.ok(gA.data.me.nextTarget.gapPts > 0);
    assert.equal(gA.data.entries[0].isMe, false);
    assert.equal(gA.data.entries[1].isMe, true);

    // Player A submits WORSE score -> must keep old best score (no duplicate row)
    const rAWorse = await req('POST', '/api/leaderboard', {
      clientToken: tokA,
      callsign: '疾風司令改',
      seed: daily.config.seed,
      map: daily.config.map,
      ai: daily.config.ai,
      doc: daily.config.doc,
      hours: 400,
      combatMen: 20000,
      pocketMen: 0,
      maxPocket: 0,
      loss: 50000,
    });
    assert.equal(rAWorse.data.improved, false);
    assert.equal(rAWorse.data.total, 2);
    assert.equal(rAWorse.data.me.callsign, '疾風司令改');
    assert.equal(rAWorse.data.me.hours, 180, 'Must retain previous faster hours');

    // Player C ties B on exact stats -> B keeps rank 1 due to earlier updated_at
    await req('POST', '/api/leaderboard', {
      clientToken: tokC,
      callsign: 'タイ挑戦者',
      seed: daily.config.seed,
      map: daily.config.map,
      ai: daily.config.ai,
      doc: daily.config.doc,
      hours: 120,
      combatMen: 20000,
      pocketMen: 55000,
      maxPocket: 30000,
      loss: 6000,
    });
    const gB = await req('GET', `/api/leaderboard?board=${encodeURIComponent('DAILY:' + today)}&token=${tokB}`);
    assert.equal(gB.data.entries[0].callsign, '包囲王');
    assert.equal(gB.data.total, 3);
  });

  await test('action: rename updates callsign across all boards for player', async () => {
    const ren = await req('POST', '/api/leaderboard', {
      action: 'rename',
      clientToken: tokA,
      callsign: '疾風の元帥',
      board: `DAILY:${today}`,
    });
    assert.equal(ren.status, 200);
    assert.equal(ren.data.callsign, '疾風の元帥');
    assert.equal(ren.data.me.callsign, '疾風の元帥');

    const modeRes = await req('GET', `/api/leaderboard?board=MODE:${daily.config.map}:${daily.config.ai}&token=${tokA}`);
    assert.equal(modeRes.data.me.callsign, '疾風の元帥');
  });

  await test('rejects invalid inputs, tutorial, and mismatched Daily config', async () => {
    const badHours = await req('POST', '/api/leaderboard', {
      clientToken: tokA, callsign: 'X', seed: 'S1', map: 'PLAINS', ai: 'NORMAL', doc: 'BLITZ',
      hours: 5, combatMen: 10000, pocketMen: 10000, maxPocket: 0, loss: 1000,
    });
    assert.equal(badHours.status, 400);

    const tut = await req('POST', '/api/leaderboard', {
      clientToken: tokA, callsign: 'X', seed: 'TUTORIAL-1', map: 'PLAINS', ai: 'GUIDED', doc: 'BLITZ',
      hours: 60, combatMen: 10000, pocketMen: 10000, maxPocket: 10000, loss: 1000,
    });
    assert.equal(tut.status, 400);

    const wrongDoc = daily.config.doc === 'BLITZ' ? 'FIREPOWER' : 'BLITZ';
    const mismatch = await req('POST', '/api/leaderboard', {
      clientToken: 'dddddddddddddddd4444444444444444',
      callsign: '別ドクトリン',
      seed: daily.config.seed,
      map: daily.config.map,
      ai: daily.config.ai,
      doc: wrongDoc,
      hours: 150,
      combatMen: 30000,
      pocketMen: 20000,
      maxPocket: 10000,
      loss: 5000,
    });
    assert.equal(mismatch.status, 200);
    assert.ok(mismatch.data.board.startsWith('MODE:'), 'Mismatched Daily config must fall back to MODE board only');
  });

  console.log(`\nAll ${passed} leaderboard tests passed.`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
