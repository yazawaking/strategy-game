/**
 * POCKET BLITZ — Cloudflare Worker + SQLite Durable Object Leaderboard API
 * Pure ES module (no "cloudflare:workers" import) so Node 22 tests can import directly.
 */

const VALID_MAPS = new Set(['PLAINS', 'FOREST', 'CORRIDOR', 'RANDOM']);
const VALID_AIS = new Set(['GUIDED', 'NORMAL', 'MASTER']);
const VALID_DOCS = new Set(['BLITZ', 'FIREPOWER', 'INFILTRATION']);
const SEED_RE = /^[A-Za-z0-9_-]{1,24}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const DAILY_SEED_RE = /^DAILY-(\d{4})(\d{2})(\d{2})$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_BODY_BYTES = 4096;
const RATE_LIMIT_PER_MIN = 20;

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function hashStr(str) {
  let v = 2166136261;
  for (const ch of String(str)) {
    v ^= ch.charCodeAt(0);
    v = Math.imul(v, 16777619);
  }
  return v >>> 0;
}

export function dailyConfigServer(dateStr) {
  const clean = DATE_RE.test(dateStr || '') ? dateStr : '2026-12-30';
  const dayNum = Math.max(
    1,
    Math.floor((Date.parse(clean + 'T00:00:00Z') - Date.parse('2026-12-30T00:00:00Z')) / 86400000) + 1
  );
  const seed = 'DAILY-' + clean.replace(/-/g, '');
  const h = hashStr(seed);
  const maps = ['PLAINS', 'FOREST', 'CORRIDOR', 'RANDOM'];
  const docs = ['BLITZ', 'FIREPOWER', 'INFILTRATION'];
  const ais = ['NORMAL', 'NORMAL', 'MASTER'];
  return {
    dayNum,
    dateStr: clean,
    config: {
      map: maps[h % maps.length],
      doc: docs[Math.floor(h / 7) % docs.length],
      ai: ais[Math.floor(h / 23) % ais.length],
      plan: 'BALANCED',
      seed,
    },
  };
}

export function isValidDateStr(dateStr, nowMs = Date.now()) {
  if (!DATE_RE.test(dateStr || '')) return false;
  const ms = Date.parse(dateStr + 'T00:00:00Z');
  if (!Number.isFinite(ms)) return false;
  if (new Date(ms).toISOString().slice(0, 10) !== dateStr) return false;
  if (dateStr < '2026-12-30') return false;
  // Allow up to +14h ahead of UTC (covers JST +9h and international timezones)
  if (ms > nowMs + 14 * 3600 * 1000) return false;
  return true;
}

export function isValidBoardKey(boardKey) {
  if (typeof boardKey !== 'string' || boardKey.length > 64) return false;
  const parts = boardKey.split(':');
  if (parts[0] === 'DAILY' && parts.length === 2) {
    return DATE_RE.test(parts[1]) && isValidDateStr(parts[1], Date.now() + 86400000);
  }
  if (parts[0] === 'MODE' && parts.length === 3) {
    return VALID_MAPS.has(parts[1]) && VALID_AIS.has(parts[2]);
  }
  if (parts[0] === 'SEED' && parts.length === 4) {
    return SEED_RE.test(parts[1]) && VALID_MAPS.has(parts[2]) && VALID_AIS.has(parts[3]);
  }
  return false;
}

export function sanitizeCallsign(raw) {
  if (typeof raw !== 'string') return '名無しの指揮官';
  let s = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
    .replace(/[<>"'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '名無しの指揮官';
  if (/https?:\/\/|\.com\b|\.jp\b|\.dev\b|\.net\b|@|\d{7,}/i.test(s)) {
    return '指揮官';
  }
  const chars = Array.from(s).slice(0, 12).join('').trim();
  return chars || '名無しの指揮官';
}

export function computeScore({ hours, combatMen, pocketMen, maxPocket, loss }) {
  const killed = combatMen + pocketMen;
  const kd = loss > 0 ? killed / loss : killed > 0 ? Infinity : 0;
  const pocket = killed > 0 ? pocketMen / killed : 0;
  const speedScore = hours <= 180 ? 40 : hours <= 300 ? 25 : 10;
  const kdScore = kd >= 5 ? 35 : kd >= 2.5 ? 20 : 10;
  const pocketScore = pocket >= 0.5 ? 25 : pocket >= 0.25 ? 15 : 0;
  const score = speedScore + kdScore + pocketScore;
  const rank = score >= 80 ? 'S' : score >= 55 ? 'A' : 'B';
  const basePts = score * 10;
  const speedPts = Math.max(0, Math.round(900 - hours * 2.2));
  const kdPts = Math.min(600, Math.round((killed / Math.max(2500, loss)) * 60));
  const pocketPts = Math.round(pocket * 500) + Math.min(300, Math.round(maxPocket / 250));
  const battlePts = basePts + speedPts + kdPts + pocketPts;
  const pocketPct = Math.round(pocket * 100);
  const kdX10 = loss > 0 ? Math.min(9999, Math.round((killed / loss) * 10)) : 9999;
  return {
    killed,
    kd,
    kdX10,
    pocket,
    pocketPct,
    speedScore,
    kdScore,
    pocketScore,
    score,
    rank,
    battlePts,
  };
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function toIntInRange(val, min, max) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  const n = Math.round(val);
  if (n < min || n > max) return null;
  return n;
}

function rankTitle(rank) {
  return rank === 'S' ? '元帥' : rank === 'A' ? '大佐' : rank === 'B' ? '少佐' : '少尉';
}

export class LeaderboardDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS scores (
        board_key TEXT NOT NULL,
        player_hash TEXT NOT NULL,
        callsign TEXT NOT NULL,
        battle_pts INTEGER NOT NULL,
        score INTEGER NOT NULL,
        rank TEXT NOT NULL,
        hours INTEGER NOT NULL,
        pocket_pct INTEGER NOT NULL,
        max_pocket INTEGER NOT NULL,
        kd_x10 INTEGER NOT NULL,
        killed INTEGER NOT NULL,
        loss INTEGER NOT NULL,
        map TEXT NOT NULL,
        ai TEXT NOT NULL,
        doc TEXT NOT NULL,
        seed TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (board_key, player_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_scores_rank
        ON scores (board_key, battle_pts DESC, hours ASC, pocket_pct DESC, updated_at ASC, player_hash ASC);
      CREATE TABLE IF NOT EXISTS rate_limits (
        actor TEXT PRIMARY KEY,
        window_min INTEGER NOT NULL,
        cnt INTEGER NOT NULL
      );
    `);
  }

  checkRateLimit(actor, nowMs) {
    const windowMin = Math.floor(nowMs / 60000);
    // Prune stale windows
    this.sql.exec('DELETE FROM rate_limits WHERE window_min < ?', windowMin - 5);
    const rows = this.sql
      .exec('SELECT window_min, cnt FROM rate_limits WHERE actor = ?', actor)
      .toArray();
    if (!rows.length || rows[0].window_min !== windowMin) {
      this.sql.exec(
        'INSERT OR REPLACE INTO rate_limits (actor, window_min, cnt) VALUES (?, ?, 1)',
        actor,
        windowMin
      );
      return true;
    }
    if (rows[0].cnt >= RATE_LIMIT_PER_MIN) {
      return false;
    }
    this.sql.exec(
      'UPDATE rate_limits SET cnt = ? WHERE actor = ?',
      rows[0].cnt + 1,
      actor
    );
    return true;
  }

  formatEntry(row, rankNum, myHash) {
    return {
      rankNum,
      callsign: row.callsign,
      battlePts: row.battle_pts,
      score: row.score,
      rank: row.rank,
      title: rankTitle(row.rank),
      hours: row.hours,
      pocketPct: row.pocket_pct,
      maxPocket: row.max_pocket,
      kdX10: row.kd_x10,
      killed: row.killed,
      loss: row.loss,
      map: row.map,
      ai: row.ai,
      doc: row.doc,
      seed: row.seed,
      updatedAt: row.updated_at,
      isMe: !!myHash && row.player_hash === myHash,
    };
  }

  readRankInfo(boardKey, myHash) {
    const totalRow = this.sql
      .exec('SELECT COUNT(*) AS total FROM scores WHERE board_key = ?', boardKey)
      .toArray()[0];
    const total = totalRow ? Number(totalRow.total) : 0;
    if (!myHash) return { total, me: null };

    const mineRows = this.sql
      .exec(
        'SELECT * FROM scores WHERE board_key = ? AND player_hash = ?',
        boardKey,
        myHash
      )
      .toArray();
    if (!mineRows.length) return { total, me: null };
    const mine = mineRows[0];

    const aheadRow = this.sql
      .exec(
        `SELECT COUNT(*) AS ahead FROM scores
         WHERE board_key = ?
           AND (
             battle_pts > ?
             OR (battle_pts = ? AND hours < ?)
             OR (battle_pts = ? AND hours = ? AND pocket_pct > ?)
             OR (battle_pts = ? AND hours = ? AND pocket_pct = ? AND updated_at < ?)
             OR (battle_pts = ? AND hours = ? AND pocket_pct = ? AND updated_at = ? AND player_hash < ?)
           )`,
        boardKey,
        mine.battle_pts,
        mine.battle_pts, mine.hours,
        mine.battle_pts, mine.hours, mine.pocket_pct,
        mine.battle_pts, mine.hours, mine.pocket_pct, mine.updated_at,
        mine.battle_pts, mine.hours, mine.pocket_pct, mine.updated_at, mine.player_hash
      )
      .toArray()[0];
    const myRank = (aheadRow ? Number(aheadRow.ahead) : 0) + 1;

    let nextTarget = null;
    if (myRank > 1) {
      const targetRows = this.sql
        .exec(
          `SELECT callsign, battle_pts, hours, pocket_pct FROM scores
           WHERE board_key = ?
           ORDER BY battle_pts DESC, hours ASC, pocket_pct DESC, updated_at ASC, player_hash ASC
           LIMIT 1 OFFSET ?`,
          boardKey,
          myRank - 2
        )
        .toArray();
      if (targetRows.length) {
        const t = targetRows[0];
        nextTarget = {
          rankNum: myRank - 1,
          callsign: t.callsign,
          battlePts: t.battle_pts,
          gapPts: Math.max(0, t.battle_pts - mine.battle_pts),
        };
      }
    }

    return {
      total,
      me: {
        ...this.formatEntry(mine, myRank, myHash),
        nextTarget,
      },
    };
  }

  getBoard(boardKey, myHash, limit = 20) {
    const safeLimit = Math.max(1, Math.min(30, Number(limit) || 20));
    const rows = this.sql
      .exec(
        `SELECT * FROM scores
         WHERE board_key = ?
         ORDER BY battle_pts DESC, hours ASC, pocket_pct DESC, updated_at ASC, player_hash ASC
         LIMIT ?`,
        boardKey,
        safeLimit
      )
      .toArray();
    const { total, me } = this.readRankInfo(boardKey, myHash);
    return {
      ok: true,
      board: boardKey,
      total,
      entries: rows.map((r, i) => this.formatEntry(r, i + 1, myHash)),
      me,
    };
  }

  upsertScore(boardKey, playerHash, callsign, stats, meta, nowMs) {
    const existing = this.sql
      .exec(
        'SELECT battle_pts, hours, pocket_pct FROM scores WHERE board_key = ? AND player_hash = ?',
        boardKey,
        playerHash
      )
      .toArray();
    if (!existing.length) {
      this.sql.exec(
        `INSERT INTO scores (
          board_key, player_hash, callsign, battle_pts, score, rank, hours,
          pocket_pct, max_pocket, kd_x10, killed, loss, map, ai, doc, seed, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        boardKey,
        playerHash,
        callsign,
        stats.battlePts,
        stats.score,
        stats.rank,
        meta.hours,
        stats.pocketPct,
        meta.maxPocket,
        stats.kdX10,
        stats.killed,
        meta.loss,
        meta.map,
        meta.ai,
        meta.doc,
        meta.seed,
        nowMs
      );
      return true;
    }

    const old = existing[0];
    const improved =
      stats.battlePts > old.battle_pts ||
      (stats.battlePts === old.battle_pts && meta.hours < old.hours) ||
      (stats.battlePts === old.battle_pts && meta.hours === old.hours && stats.pocketPct > old.pocket_pct);

    if (improved) {
      this.sql.exec(
        `UPDATE scores
         SET callsign = ?, battle_pts = ?, score = ?, rank = ?, hours = ?,
             pocket_pct = ?, max_pocket = ?, kd_x10 = ?, killed = ?, loss = ?,
             map = ?, ai = ?, doc = ?, seed = ?, updated_at = ?
         WHERE board_key = ? AND player_hash = ?`,
        callsign,
        stats.battlePts,
        stats.score,
        stats.rank,
        meta.hours,
        stats.pocketPct,
        meta.maxPocket,
        stats.kdX10,
        stats.killed,
        meta.loss,
        meta.map,
        meta.ai,
        meta.doc,
        meta.seed,
        nowMs,
        boardKey,
        playerHash
      );
      return true;
    }

    // Keep existing best score; only sync latest callsign
    this.sql.exec(
      'UPDATE scores SET callsign = ? WHERE board_key = ? AND player_hash = ?',
      callsign,
      boardKey,
      playerHash
    );
    return false;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/leaderboard') {
      return jsonRes({ ok: false, error: 'not_found' }, 404);
    }

    if (request.method === 'GET') {
      const boardKey = url.searchParams.get('board') || '';
      if (!isValidBoardKey(boardKey)) {
        return jsonRes({ ok: false, error: 'invalid_board' }, 400);
      }
      const rawToken = url.searchParams.get('token') || '';
      const myHash = TOKEN_RE.test(rawToken)
        ? (await sha256Hex('pb-lb-v1:' + rawToken)).slice(0, 16)
        : null;
      const limit = Number(url.searchParams.get('limit') || '20');
      return jsonRes(this.getBoard(boardKey, myHash, limit));
    }

    if (request.method === 'POST') {
      const contentLen = Number(request.headers.get('content-length') || '0');
      if (contentLen > MAX_BODY_BYTES) {
        return jsonRes({ ok: false, error: 'payload_too_large' }, 413);
      }
      let rawText;
      try {
        rawText = await request.text();
      } catch {
        return jsonRes({ ok: false, error: 'invalid_body' }, 400);
      }
      if (rawText.length > MAX_BODY_BYTES) {
        return jsonRes({ ok: false, error: 'payload_too_large' }, 413);
      }
      let body;
      try {
        body = JSON.parse(rawText);
      } catch {
        return jsonRes({ ok: false, error: 'invalid_json' }, 400);
      }
      if (!body || typeof body !== 'object') {
        return jsonRes({ ok: false, error: 'invalid_body' }, 400);
      }

      const clientToken = typeof body.clientToken === 'string' ? body.clientToken.trim() : '';
      if (!TOKEN_RE.test(clientToken)) {
        return jsonRes({ ok: false, error: 'invalid_token' }, 400);
      }
      const playerHash = (await sha256Hex('pb-lb-v1:' + clientToken)).slice(0, 16);
      const nowMs = Date.now();
      const ip = request.headers.get('cf-connecting-ip') || '';
      const actor = ip ? 'ip:' + (await sha256Hex('pb-rl:' + ip)).slice(0, 12) : 'p:' + playerHash;
      if (!this.checkRateLimit(actor, nowMs)) {
        return jsonRes({ ok: false, error: 'rate_limited' }, 429);
      }

      const callsign = sanitizeCallsign(body.callsign);

      // Rename action
      if (body.action === 'rename') {
        this.sql.exec('UPDATE scores SET callsign = ? WHERE player_hash = ?', callsign, playerHash);
        const boardKey = typeof body.board === 'string' ? body.board : '';
        if (isValidBoardKey(boardKey)) {
          return jsonRes({ ...this.getBoard(boardKey, playerHash, 20), callsign });
        }
        return jsonRes({ ok: true, callsign });
      }

      // Score submission
      const seed = typeof body.seed === 'string' ? body.seed.trim() : '';
      const map = typeof body.map === 'string' ? body.map.trim() : '';
      const ai = typeof body.ai === 'string' ? body.ai.trim() : '';
      const doc = typeof body.doc === 'string' ? body.doc.trim() : '';

      if (!SEED_RE.test(seed) || /^TUTORIAL/i.test(seed)) {
        return jsonRes({ ok: false, error: 'invalid_seed' }, 400);
      }
      if (!VALID_MAPS.has(map) || !VALID_AIS.has(ai) || !VALID_DOCS.has(doc)) {
        return jsonRes({ ok: false, error: 'invalid_config' }, 400);
      }

      const hours = toIntInRange(body.hours, 24, 2400);
      const combatMen = toIntInRange(body.combatMen, 0, 300000);
      const pocketMen = toIntInRange(body.pocketMen, 0, 300000);
      const loss = toIntInRange(body.loss, 0, 250000);
      if (hours === null || combatMen === null || pocketMen === null || loss === null) {
        return jsonRes({ ok: false, error: 'invalid_stats' }, 400);
      }
      const killed = combatMen + pocketMen;
      if (killed < 7000 || killed > 350000) {
        return jsonRes({ ok: false, error: 'invalid_killed' }, 400);
      }
      const maxPocket = toIntInRange(body.maxPocket, 0, pocketMen);
      if (maxPocket === null) {
        return jsonRes({ ok: false, error: 'invalid_max_pocket' }, 400);
      }

      // Recompute official score server-side (ignore any client-supplied score/battlePts)
      const stats = computeScore({ hours, combatMen, pocketMen, maxPocket, loss });
      const meta = { hours, maxPocket, loss, map, ai, doc, seed };

      const modeBoard = `MODE:${map}:${ai}`;
      const seedBoard = `SEED:${seed}:${map}:${ai}`;
      const boards = [modeBoard, seedBoard];

      let dailyBoard = null;
      const dm = DAILY_SEED_RE.exec(seed);
      if (dm) {
        const dateStr = `${dm[1]}-${dm[2]}-${dm[3]}`;
        if (isValidDateStr(dateStr, nowMs)) {
          const dCfg = dailyConfigServer(dateStr).config;
          if (map === dCfg.map && ai === dCfg.ai && doc === dCfg.doc) {
            dailyBoard = `DAILY:${dateStr}`;
            boards.push(dailyBoard);
          }
        }
      }

      let improvedPrimary = false;
      const primaryBoard = dailyBoard || modeBoard;
      for (const bKey of boards) {
        const imp = this.upsertScore(bKey, playerHash, callsign, stats, meta, nowMs);
        if (bKey === primaryBoard) improvedPrimary = imp;
      }

      const primary = this.getBoard(primaryBoard, playerHash, 20);
      const seedInfo = this.readRankInfo(seedBoard, playerHash);
      const modeInfo = primaryBoard === modeBoard ? { total: primary.total, me: primary.me } : this.readRankInfo(modeBoard, playerHash);

      return jsonRes({
        ...primary,
        improved: improvedPrimary,
        submitted: {
          battlePts: stats.battlePts,
          score: stats.score,
          rank: stats.rank,
          title: rankTitle(stats.rank),
          hours,
          pocketPct: stats.pocketPct,
          kdX10: stats.kdX10,
        },
        callsign,
        seedSummary: {
          board: seedBoard,
          total: seedInfo.total,
          myRank: seedInfo.me ? seedInfo.me.rankNum : null,
        },
        modeSummary: {
          board: modeBoard,
          total: modeInfo.total,
          myRank: modeInfo.me ? modeInfo.me.rankNum : null,
        },
      });
    }

    return jsonRes({ ok: false, error: 'method_not_allowed' }, 405);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      if (url.pathname === '/api/leaderboard') {
        const id = env.LEADERBOARD.idFromName('global-v1');
        const stub = env.LEADERBOARD.get(id);
        return stub.fetch(request);
      }
      return jsonRes({ ok: false, error: 'not_found' }, 404);
    }
    if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  },
};
