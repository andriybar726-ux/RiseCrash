const http = require("node:http");
const crypto = require("node:crypto");
const { Pool } = require("pg");

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = process.env.ADMIN_ID;
const DATABASE_URL = process.env.DATABASE_URL;

const MAX_BET = 500;
const MIN_BET = 1;
const START_BALANCE = 0;

if (
  !BOT_TOKEN ||
  !DATABASE_URL ||
  !/^\d+$/.test(ADMIN_ID || "")
) {
  console.error(
    "Перевір BOT_TOKEN, ADMIN_ID та DATABASE_URL"
  );
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on("error", err => {
  console.error("PostgreSQL:", err.message);
});

const sessions = new Map();
const online = new Map();

function fail(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function json(res, data, status = 200) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  let body = "";

  for await (const chunk of req) {
    body += chunk;

    if (body.length > 20000) {
      fail("Занадто великий запит");
    }
  }

  try {
    return JSON.parse(body || "{}");
  } catch {
    fail("Неправильний формат запиту");
  }
}

async function transaction(fn) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// ================= DATABASE =================

async function initDB() {
  await pool.query(`
    CREATE SEQUENCE IF NOT EXISTS rc_public_ids
    START WITH 100001;

    CREATE TABLE IF NOT EXISTS rc_players (
      id BIGINT PRIMARY KEY
        DEFAULT nextval('rc_public_ids'),

      telegram_id BIGINT UNIQUE NOT NULL,

      name TEXT NOT NULL,
      username TEXT,

      balance NUMERIC(16,2)
        NOT NULL DEFAULT 0
        CHECK(balance >= 0),

      banned BOOLEAN NOT NULL DEFAULT FALSE,

      created_at TIMESTAMPTZ
        NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS rc_rounds (
      id BIGSERIAL PRIMARY KEY,
      start_ms BIGINT NOT NULL,
      crash_ms BIGINT NOT NULL,
      crash_x INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rc_bets (
      id BIGSERIAL PRIMARY KEY,

      player_id BIGINT NOT NULL
        REFERENCES rc_players(id),

      round_id BIGINT NOT NULL
        REFERENCES rc_rounds(id),

      amount NUMERIC(16,2) NOT NULL
        CHECK(amount >= 1 AND amount <= 500),

      cash_x INTEGER,

      payout NUMERIC(16,2),

      created_at TIMESTAMPTZ
        NOT NULL DEFAULT NOW(),

      UNIQUE(player_id, round_id)
    );

    CREATE INDEX IF NOT EXISTS rc_round_bets_idx
      ON rc_bets(round_id);

    CREATE TABLE IF NOT EXISTS rc_admin_logs (
      id BIGSERIAL PRIMARY KEY,

      request_id UUID UNIQUE NOT NULL,

      admin_id BIGINT NOT NULL,

      player_id BIGINT NOT NULL
        REFERENCES rc_players(id),

      action TEXT NOT NULL,

      amount NUMERIC(16,2) DEFAULT 0,

      balance_after NUMERIC(16,2),

      created_at TIMESTAMPTZ
        NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS rc_logs_player_idx
      ON rc_admin_logs(player_id, created_at DESC);
  `);

  console.log("✅ PostgreSQL підключено");
  console.log("✅ Таблиці RiseCrash готові");
}

// ================= TELEGRAM =================

function verifyTelegram(initData) {
  if (typeof initData !== "string") {
    fail("Відкрий гру через Telegram", 401);
  }

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");

  if (!hash || !/^[a-f0-9]{64}$/.test(hash)) {
    fail("Помилка авторизації Telegram", 401);
  }

  params.delete("hash");

  const checkString = [...params.entries()]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => key + "=" + value)
    .join("\n");

  const secret = crypto
    .createHmac("sha256", "WebAppData")
    .update(BOT_TOKEN)
    .digest();

  const expected = crypto
    .createHmac("sha256", secret)
    .update(checkString)
    .digest();

  const received = Buffer.from(hash, "hex");

  if (
    received.length !== expected.length ||
    !crypto.timingSafeEqual(received, expected)
  ) {
    fail("Telegram не підтвердив авторизацію", 401);
  }

  const authDate = Number(params.get("auth_date"));
  const now = Math.floor(Date.now() / 1000);

  if (
    !Number.isFinite(authDate) ||
    now - authDate > 86400 ||
    authDate > now + 60
  ) {
    fail("Перевідкрий гру через Telegram", 401);
  }

  let user;

  try {
    user = JSON.parse(params.get("user"));
  } catch {
    fail("Не знайдено профіль Telegram", 401);
  }

  if (!user || !Number.isSafeInteger(user.id)) {
    fail("Неправильний Telegram ID", 401);
  }

  return user;
}

async function login(initData) {
  const user = verifyTelegram(initData);

  const name = String(
    user.first_name || "Гравець"
  ).slice(0, 40);

  const username = String(
    user.username || ""
  ).slice(0, 40);

  let result = await pool.query(`
    UPDATE rc_players
    SET name = $2, username = $3
    WHERE telegram_id = $1
    RETURNING *
  `, [user.id, name, username]);

  if (!result.rows.length) {
    result = await pool.query(`
      INSERT INTO rc_players(
        telegram_id, name, username, balance
      )
      VALUES($1, $2, $3, $4)
      ON CONFLICT(telegram_id)
      DO UPDATE SET
        name = EXCLUDED.name,
        username = EXCLUDED.username
      RETURNING *
    `, [
      user.id,
      name,
      username,
      START_BALANCE
    ]);
  }

  const player = result.rows[0];

  if (player.banned) {
    fail("Ваш акаунт заблоковано", 403);
  }

  const token = crypto.randomBytes(32)
    .toString("hex");

  sessions.set(token, {
    id: player.id,
    telegramId: String(user.id),
    expires: Date.now() + 86400000
  });

  online.set(player.id, Date.now());

  return {
    token,
    id: player.id,
    name: player.name,
    balance: Number(player.balance),
    admin: String(user.id) === ADMIN_ID
  };
}

function getSession(req) {
  const auth = req.headers.authorization || "";
  const token = auth.replace(/^Bearer /, "");
  const session = sessions.get(token);

  if (!session || session.expires < Date.now()) {
    sessions.delete(token);
    fail("Потрібна повторна авторизація", 401);
  }

  online.set(session.id, Date.now());

  return session;
}

function checkAdmin(session) {
  if (session.telegramId !== ADMIN_ID) {
    fail("Немає доступу", 403);
  }
}

function onlineCount() {
  const now = Date.now();
  let count = 0;

  for (const [id, last] of online) {
    if (now - last < 10000) {
      count++;
    } else {
      online.delete(id);
    }
  }

  return count;
}

setInterval(() => {
  for (const [token, session] of sessions) {
    if (session.expires < Date.now()) {
      sessions.delete(token);
    }
  }

  onlineCount();
}, 60000);

// ================= CRASH =================

function generateCrash() {
  const chance = crypto.randomInt(100);

  if (chance < 35) {
    return crypto.randomInt(101, 150);
  }

  if (chance < 65) {
    return crypto.randomInt(150, 200);
  }

  if (chance < 90) {
    return crypto.randomInt(200, 300);
  }

  if (chance < 99) {
    return crypto.randomInt(300, 500);
  }

  return crypto.randomInt(500, 1001);
}

function multiplier(start, now) {
  const seconds = Math.max(0, now - start) / 1000;

  return Math.floor(
    Math.exp(seconds * 0.205) * 100
  );
}

function roundInfo(round) {
  const now = Date.now();
  const start = Number(round.start_ms);
  const crash = Number(round.crash_ms);

  let phase = "waiting";
  let x = 100;

  if (now >= crash) {
    phase = "crashed";
    x = round.crash_x;
  } else if (now >= start) {
    phase = "flying";
    x = multiplier(start, now);
  }

  return {
    round: round.id,
    phase,
    multiplier: x / 100,
    countdown: Math.max(0, (start - now) / 1000)
  };
}

let currentRound = null;
let history = [];
let changingRound = false;

async function updateRound() {
  if (changingRound) return;

  if (
    currentRound &&
    Date.now() < Number(currentRound.crash_ms) + 3000
  ) {
    return;
  }

  changingRound = true;

  try {
    const round = await transaction(async client => {
      await client.query(
        "SELECT pg_advisory_xact_lock(78451236)"
      );

      const previous = await client.query(`
        SELECT *
        FROM rc_rounds
        ORDER BY id DESC
        LIMIT 1
      `);

      const old = previous.rows[0];

      if (
        old &&
        Date.now() < Number(old.crash_ms) + 3000
      ) {
        return old;
      }

      const crashX = generateCrash();
      const start = Date.now() + 5000;

      const crash = start + Math.ceil(
        Math.log(crashX / 100) / 0.205 * 1000
      );

      const result = await client.query(`
        INSERT INTO rc_rounds(
          start_ms, crash_ms, crash_x
        )
        VALUES($1, $2, $3)
        RETURNING *
      `, [start, crash, crashX]);

      return result.rows[0];
    });

    const previous = await pool.query(`
      SELECT crash_x
      FROM rc_rounds
      WHERE id < $1
      ORDER BY id DESC
      LIMIT 20
    `, [round.id]);

    history = previous.rows.map(
      item => item.crash_x / 100
    );

    currentRound = round;
  } finally {
    changingRound = false;
  }
}

async function getState(session) {
  const round = currentRound;

  if (!round) {
    fail("Зачекай запуску раунду");
  }

  const result = await pool.query(`
    SELECT
      p.id,
      p.name,
      p.balance,
      p.banned,
      (
        SELECT COALESCE(
          json_agg(
            json_build_object(
              'id', b.player_id::text,
              'name', pl.name,
              'amount', b.amount,
              'cash', b.cash_x,
              'payout', b.payout
            )
            ORDER BY b.id
          ),
          '[]'::json
        )
        FROM rc_bets b
        JOIN rc_players pl
          ON pl.id = b.player_id
        WHERE b.round_id = $2
      ) AS bets
    FROM rc_players p
    WHERE p.id = $1
  `, [session.id, round.id]);

  const player = result.rows[0];

  if (!player || player.banned) {
    fail("Ваш акаунт заблоковано", 403);
  }

  const info = roundInfo(round);

  const bets = player.bets.map(b => ({
    name: b.name,
    amount: Number(b.amount),
    out: b.cash ? b.cash / 100 : null,
    payout: Number(b.payout || 0),
    lost: info.phase === "crashed" && !b.cash,
    mine: b.id === session.id
  }));

  return {
    ...info,
    id: player.id,
    name: player.name,
    balance: Number(player.balance),
    admin: session.telegramId === ADMIN_ID,
    online: onlineCount(),
    history: info.phase === "crashed"
      ? [round.crash_x / 100, ...history].slice(0, 20)
      : history,
    bets,
    own: bets.find(b => b.mine) || null
  };
}

// ================= BETS =================

async function gameAction(session, data) {
  const round = currentRound;

  if (!round || String(data.round) !== round.id) {
    fail("Раунд уже змінився");
  }

  return transaction(async client => {
    const result = await client.query(`
      SELECT *
      FROM rc_players
      WHERE id = $1
      FOR UPDATE
    `, [session.id]);

    const player = result.rows[0];

    if (!player || player.banned) {
      fail("Акаунт заблоковано", 403);
    }

    if (currentRound.id !== round.id) {
      fail("Раунд завершився");
    }

    const now = Date.now();

    if (data.action === "bet") {
      if (now >= Number(round.start_ms)) {
        fail("Прийом ставок завершено");
      }

      const amount = Number(data.amount);

      if (
        !Number.isFinite(amount) ||
        amount < MIN_BET ||
        amount > MAX_BET ||
        Math.abs(
          amount * 100 - Math.round(amount * 100)
        ) > 0.000001
      ) {
        fail("Ставка від 1 до 500 G");
      }

      if (Number(player.balance) < amount) {
        fail("Недостатньо голди");
      }

      const inserted = await client.query(`
        INSERT INTO rc_bets(
          player_id, round_id, amount
        )
        VALUES($1, $2, $3)
        ON CONFLICT(player_id, round_id)
        DO NOTHING
        RETURNING id
      `, [session.id, round.id, amount]);

      if (!inserted.rowCount) {
        fail("Ставку вже зроблено");
      }

      await client.query(`
        UPDATE rc_players
        SET balance = balance - $1
        WHERE id = $2
      `, [amount, session.id]);

      return {
        message: "Ставку прийнято!"
      };
    }

    if (data.action === "cash") {
      if (now < Number(round.start_ms)) {
        fail("Літак ще не злетів");
      }

      if (now >= Number(round.crash_ms)) {
        fail("Літак уже впав");
      }

      const x = multiplier(
        Number(round.start_ms),
        now
      );

      const result = await client.query(`
        UPDATE rc_bets
        SET
          cash_x = $1,
          payout = ROUND(amount * $1::numeric / 100, 2)
        WHERE player_id = $2
          AND round_id = $3
          AND cash_x IS NULL
        RETURNING payout
      `, [x, session.id, round.id]);

      if (!result.rowCount) {
        fail("Немає активної ставки");
      }

      const payout = result.rows[0].payout;

      await client.query(`
        UPDATE rc_players
        SET balance = balance + $1
        WHERE id = $2
      `, [payout, session.id]);

      return {
        message: "Забрано " + payout + " G"
      };
    }

    fail("Невідома дія");
  });
}

// ================= ADMIN =================

async function adminInfo(session, data) {
  checkAdmin(session);

  const total = await pool.query(`
    SELECT COUNT(*) AS total FROM rc_players
  `);

  const result = {
    total: Number(total.rows[0].total),
    online: onlineCount()
  };

  if (!data.id) return result;

  const id = String(data.id).trim();

  if (!/^\d{6,15}$/.test(id)) {
    fail("Введи правильний ігровий ID");
  }

  const players = await pool.query(`
    SELECT
      p.id,
      p.name,
      p.username,
      p.balance,
      p.banned,
      COUNT(b.id) AS games,

      COUNT(b.id) FILTER(
        WHERE b.cash_x IS NOT NULL
      ) AS wins,

      COUNT(b.id) FILTER(
        WHERE b.cash_x IS NULL
          AND r.crash_ms <= $2
      ) AS losses

    FROM rc_players p

    LEFT JOIN rc_bets b
      ON b.player_id = p.id

    LEFT JOIN rc_rounds r
      ON r.id = b.round_id

    WHERE p.id = $1

    GROUP BY p.id
  `, [id, Date.now()]);

  if (!players.rows.length) {
    fail("Гравця не знайдено");
  }

  const logs = await pool.query(`
    SELECT
      action,
      amount,
      balance_after,
      created_at
    FROM rc_admin_logs
    WHERE player_id = $1
    ORDER BY id DESC
    LIMIT 20
  `, [id]);

  result.player = players.rows[0];
  result.logs = logs.rows;

  return result;
}

async function adminAction(session, data) {
  checkAdmin(session);

  const id = String(data.id || "");
  const action = data.action;
  const amount = Number(data.amount || 0);

  if (!/^\d{6,15}$/.test(id)) {
    fail("Неправильний ID");
  }

  if (
    !["give", "take", "ban", "unban"].includes(action)
  ) {
    fail("Невідома дія адміністратора");
  }

  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
      .test(data.requestId || "")
  ) {
    fail("Неправильний номер операції");
  }

  if (
    ["give", "take"].includes(action) &&
    (
      !Number.isSafeInteger(amount) ||
      amount < 1 ||
      amount > 1000000
    )
  ) {
    fail("Введи цілу суму від 1 до 1 000 000 G");
  }

  return transaction(async client => {
    const result = await client.query(`
      SELECT *
      FROM rc_players
      WHERE id = $1
      FOR UPDATE
    `, [id]);

    const player = result.rows[0];

    if (!player) {
      fail("Гравця не знайдено");
    }

    if (
      action === "ban" &&
      String(player.telegram_id) === ADMIN_ID
    ) {
      fail("Не можна заблокувати себе");
    }

    const previous = await client.query(`
      SELECT id
      FROM rc_admin_logs
      WHERE request_id = $1
    `, [data.requestId]);

    if (previous.rowCount) {
      return {
        message: "Операцію вже виконано"
      };
    }

    if (action === "give") {
      await client.query(`
        UPDATE rc_players
        SET balance = balance + $1
        WHERE id = $2
      `, [amount, id]);
    }

    if (action === "take") {
      if (Number(player.balance) < amount) {
        fail("У гравця недостатньо голди");
      }

      await client.query(`
        UPDATE rc_players
        SET balance = balance - $1
        WHERE id = $2
      `, [amount, id]);
    }

    if (action === "ban" || action === "unban") {
      await client.query(`
        UPDATE rc_players
        SET banned = $1
        WHERE id = $2
      `, [action === "ban", id]);
    }

    const updated = await client.query(`
      SELECT balance
      FROM rc_players
      WHERE id = $1
    `, [id]);

    const balance = updated.rows[0].balance;

    await client.query(`
      INSERT INTO rc_admin_logs(
        request_id,
        admin_id,
        player_id,
        action,
        amount,
        balance_after
      )
      VALUES($1, $2, $3, $4, $5, $6)
    `, [
      data.requestId,
      session.telegramId,
      id,
      action,
      ["give", "take"].includes(action) ? amount : 0,
      balance
    ]);

    return {
      message: "Операцію виконано ✅",
      balance: Number(balance)
    };
  });
}

// ================= WEBSITE =================

const HTML = String.raw`
<!doctype html>
<html lang="uk">
<head>
<meta charset="utf-8">
<meta name="viewport"
content="width=device-width,initial-scale=1,maximum-scale=1">

<title>RiseCrash</title>

<script src="https://telegram.org/js/telegram-web-app.js"></script>

<style>
*{
  box-sizing:border-box;
  -webkit-tap-highlight-color:transparent;
}

body{
  margin:0;
  background:#080911;
  color:#f5f5ff;
  font-family:Arial,sans-serif;
}

main{
  max-width:520px;
  margin:auto;
  padding:15px;
  padding-bottom:40px;
}

button,input{
  font:inherit;
  border:none;
  border-radius:13px;
  outline:none;
}

button{
  background:#25263b;
  color:white;
  padding:13px;
  font-weight:700;
  cursor:pointer;
  transition:transform .15s;
}

button:active{
  transform:scale(.96);
}

button:disabled{
  opacity:.5;
  cursor:default;
}

input{
  width:100%;
  background:#0d0e19;
  border:1px solid #303249;
  color:white;
  padding:15px;
  text-align:center;
  min-width:0;
}

header,.row{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:9px;
}

header{
  margin:5px 0 17px;
}

.logo{
  font-size:25px;
  font-weight:900;
  letter-spacing:-1px;
}

.purple{
  color:#a78bfa;
}

.green{
  color:#40e6a0;
}

.red{
  color:#ff617d;
}

.gold{
  color:#ffcf4a;
}

.muted{
  color:#8f93ae;
  font-size:13px;
}

.card{
  background:#141522;
  border:1px solid #25263b;
  border-radius:21px;
  padding:16px;
  margin-bottom:12px;
}

.profile{
  background:linear-gradient(
    120deg,#231743,#17182b
  );
  border-color:#39275b;
}

.avatar{
  width:46px;
  height:46px;
  background:#7549e8;
  border-radius:15px;
  display:grid;
  place-items:center;
  font-size:24px;
  flex-shrink:0;
}

.name{
  font-size:17px;
  font-weight:bold;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}

.profileText{
  flex:1;
  min-width:0;
}

.balance{
  margin-top:17px;
  font-size:32px;
  font-weight:900;
  color:#ffcf4a;
}

.copy{
  padding:10px 12px;
  background:#ffffff12;
  font-size:15px;
}

.demo{
  background:#fcba1520;
  color:#ffd35b;
  border-radius:8px;
  padding:5px 8px;
  font-size:11px;
  font-weight:bold;
}

#history{
  display:flex;
  gap:7px;
  overflow:auto;
  scrollbar-width:none;
  margin:13px 0;
}

.chip{
  white-space:nowrap;
  background:#1d2032;
  font-size:13px;
  font-weight:bold;
  border-radius:10px;
  padding:9px 12px;
}

.game{
  height:258px;
  position:relative;
  overflow:hidden;
  background:radial-gradient(
    circle at 70% 80%,#25154a,#10111f 75%
  );
  border:1px solid #30264c;
  border-radius:22px;
  margin-bottom:12px;
}

canvas{
  width:100%;
  height:100%;
  display:block;
}

#multiplier{
  position:absolute;
  top:34%;
  width:100%;
  text-align:center;
  font-weight:900;
  font-size:49px;
  pointer-events:none;
  text-shadow:0 0 25px #a76aff75;
}

#phase{
  position:absolute;
  top:59%;
  width:100%;
  text-align:center;
  font-size:14px;
  color:#bfc4e8;
  pointer-events:none;
}

#round{
  position:absolute;
  left:15px;
  top:14px;
  color:#9495b6;
  font-size:12px;
}

#progress{
  position:absolute;
  bottom:0;
  left:0;
  height:4px;
  background:#9061ff;
  width:0;
}

#amount{
  font-size:21px;
  font-weight:800;
}

.step{
  width:60px;
  font-size:21px;
}

.quick{
  display:grid;
  grid-template-columns:repeat(6,1fr);
  gap:6px;
  margin:11px 0;
}

.quick button{
  padding:11px 2px;
  font-size:13px;
}

.primary{
  width:100%;
  background:linear-gradient(
    115deg,#7247ec,#a057fb
  );
  font-size:17px;
  padding:18px;
  box-shadow:0 6px 25px #713bec30;
}

.cash{
  background:linear-gradient(
    115deg,#0caa73,#1dc98a
  );
}

.adminButton{
  background:linear-gradient(
    120deg,#795213,#ae7a20
  );
  width:100%;
  margin-bottom:12px;
}

.hidden{
  display:none!important;
}

.betrow{
  display:grid;
  grid-template-columns:1fr 80px 85px;
  gap:6px;
  align-items:center;
  border-bottom:1px solid #27283c;
  padding:13px 0;
  font-size:13px;
}

.betrow span{
  overflow:hidden;
  white-space:nowrap;
  text-overflow:ellipsis;
}

.betrow span:last-child{
  text-align:right;
}

.mine{
  color:#bd9bff;
}

h3{
  margin:3px 0 14px;
  font-size:17px;
}

#toast{
  position:fixed;
  bottom:25px;
  left:50%;
  transform:translateX(-50%);
  width:max-content;
  max-width:90%;
  padding:15px 20px;
  background:#343052;
  color:white;
  border:1px solid #6b51a5;
  border-radius:16px;
  z-index:100;
  text-align:center;
  box-shadow:0 8px 35px #0008;
}

#loading{
  position:fixed;
  inset:0;
  background:#080911;
  display:grid;
  place-items:center;
  z-index:50;
  padding:25px;
  text-align:center;
}

#adminPanel{
  position:fixed;
  inset:0;
  background:#080911;
  z-index:30;
  overflow-y:auto;
}

.adminGrid{
  display:grid;
  grid-template-columns:1fr 1fr;
  gap:9px;
  margin-top:11px;
}

.give{
  background:#118456;
}

.take{
  background:#b34259;
}

.adminStats{
  line-height:2;
  font-size:15px;
  white-space:pre-line;
}

.log{
  padding:12px 0;
  border-bottom:1px solid #303044;
  font-size:13px;
  line-height:1.7;
}

details{
  color:#9295b2;
  font-size:13px;
  line-height:1.7;
}

summary{
  cursor:pointer;
}

.center{
  text-align:center;
}

.small{
  font-size:12px;
}

</style>
</head>

<body>

<div id="loading">
  <div>
    <div class="logo">⚡ Rise<span class="purple">Crash</span></div>
    <br>
    <div id="loadingText">Підключення до Telegram...</div>
  </div>
</div>

<main>

<header>
  <div class="logo">
    ⚡ Rise<span class="purple">Crash</span>
  </div>

  <div class="green">
    ● <span id="online">0</span> онлайн
  </div>
</header>

<section class="card profile">

  <div class="row">
    <div class="avatar">👤</div>

    <div class="profileText">
      <div class="name" id="name">Гравець</div>
      <div class="muted">
        ID: <span id="playerId">------</span>
      </div>
    </div>

    <button class="copy" id="copyId">📋</button>
  </div>

  <div class="row" style="margin-top:18px">
    <span class="muted">ВАШ БАЛАНС</span>
    <span class="demo">DEMO</span>
  </div>

  <div class="balance" style="margin-top:6px">
    🪙 <span id="balance">0.00</span> G
  </div>

</section>

<button id="adminOpen"
class="adminButton hidden">
  👑 ПАНЕЛЬ АДМІНІСТРАТОРА
</button>

<div id="history"></div>

<section class="game">

  <canvas id="canvas"></canvas>

  <div id="round">Раунд №0</div>
  <div id="multiplier">1.00x</div>
  <div id="phase">Очікування...</div>
  <div id="progress"></div>

</section>

<section class="card">

  <div class="row" style="margin-bottom:12px">
    <b>Ваша ставка</b>
    <span class="muted">1–500 G</span>
  </div>

  <div class="row">

    <button class="step" id="minus">−</button>

    <input
      type="number"
      id="amount"
      inputmode="decimal"
      min="1"
      max="500"
      value="10"
    >

    <button class="step" id="plus">+</button>

  </div>

  <div class="quick">
    <button data-bet="10">10</button>
    <button data-bet="25">25</button>
    <button data-bet="50">50</button>
    <button data-bet="100">100</button>
    <button data-bet="250">250</button>
    <button data-bet="500">MAX</button>
  </div>

  <button class="primary" id="action">
    ЗРОБИТИ СТАВКУ
  </button>

  <div class="center muted"
    style="margin-top:13px">
    Тестова голда без реальної вартості
  </div>

</section>

<section class="card">

  <div class="row">
    <h3>👥 Ставки</h3>
    <b class="gold" id="totalBets">0 G</b>
  </div>

  <div class="betrow muted">
    <span>Гравець</span>
    <span>Ставка</span>
    <span>Результат</span>
  </div>

  <div id="bets"></div>

</section>

<section class="card">
  <details>
    <summary>📖 Правила гри</summary>

    Зроби ставку до зльоту літака.
    Забери виграш до падіння.
    Якщо не встигнеш — ставка програє.
    <br><br>

    Усі гравці беруть участь в одному раунді.
    Розмір ставки не впливає на точку падіння.
    <br><br>

    35% — 1.01–1.49x<br>
    30% — 1.50–1.99x<br>
    25% — 2.00–2.99x<br>
    9% — 3.00–4.99x<br>
    1% — 5.00–10.00x<br><br>

    Остаточний результат визначає сервер
    під час обробки команди.
  </details>
</section>

<div class="muted center">
  RiseCrash 4.0 • DEMO
</div>

</main>

<div class="hidden" id="adminPanel">

<main>

<header>
  <div class="logo">👑 Адмінка</div>
  <button id="adminClose">✕</button>
</header>

<section class="card">
  <div class="row">
    <div>
      <div class="muted">Гравців</div>
      <h2 id="adminTotal">0</h2>
    </div>
    <div>
      <div class="muted">Онлайн</div>
      <h2 class="green" id="adminOnline">0</h2>
    </div>
  </div>
</section>

<section class="card">

  <h3>🔍 Пошук гравця</h3>

  <div class="row">
    <input id="searchId"
      inputmode="numeric"
      placeholder="Ігровий ID">

    <button id="searchButton">
      Знайти
    </button>
  </div>

</section>

<section class="card hidden" id="playerCard">

  <h3 id="adminPlayerName">Гравець</h3>

  <div class="adminStats" id="playerStats"></div>

  <br>

  <input id="adminAmount"
    type="number"
    inputmode="numeric"
    placeholder="Кількість голди">

  <div class="adminGrid">
    <button class="give" data-admin="give">
      ➕ Видати
    </button>

    <button class="take" data-admin="take">
      ➖ Забрати
    </button>

    <button data-admin="ban">
      🚫 Блок
    </button>

    <button data-admin="unban">
      ✅ Розблок
    </button>
  </div>

</section>

<section class="card hidden" id="logsCard">
  <h3>📜 Історія операцій</h3>
  <div id="logs"></div>
</section>

</main>
</div>

<div id="toast" class="hidden"></div>

<script>

const $ = id => document.getElementById(id);

const tg = window.Telegram?.WebApp;

tg?.ready();
tg?.expand();

let token = "";
let state = null;
let stateTime = 0;
let busy = false;
let adminBusy = false;
let selectedId = null;
let toastTimer;
let stopped = false;

function money(n){
  return Number(n).toFixed(2);
}

function toast(message){
  $("toast").textContent = message;
  $("toast").classList.remove("hidden");

  clearTimeout(toastTimer);

  toastTimer = setTimeout(()=>{
    $("toast").classList.add("hidden");
  },3000);
}

async function api(path,data){
  const options = {
    method:data ? "POST" : "GET",
    headers:{
      "Content-Type":"application/json",
      "Authorization":"Bearer " + token
    }
  };

  if(data){
    options.body = JSON.stringify(data);
  }

  const response = await fetch(path,options);

  const result = await response.json();

  if(!response.ok){
    const error = new Error(
      result.error || "Помилка сервера"
    );

    error.status = response.status;
    throw error;
  }

  return result;
}

async function authorize(){
  if(!tg?.initData){
    $("loadingText").textContent =
      "Відкрий RiseCrash через кнопку гри у Telegram-боті.";
    return false;
  }

  try{
    const data = await api("/api/login",{
      initData:tg.initData
    });

    token = data.token;

    $("name").textContent = data.name;
    $("playerId").textContent = data.id;
    $("balance").textContent = money(data.balance);

    $("adminOpen").classList.toggle(
      "hidden",!data.admin
    );

    $("loading").classList.add("hidden");

    return true;

  }catch(error){
    $("loadingText").textContent = error.message;
    $("loading").classList.remove("hidden");
    return false;
  }
}

$("copyId").onclick = async ()=>{
  const id = $("playerId").textContent;

  try{
    await navigator.clipboard.writeText(id);
    toast("✅ ID скопійовано: " + id);
  }catch{
    prompt("Твій ID:",id);
  }
};

function render(s){
  state = s;
  stateTime = performance.now();

  $("online").textContent = s.online;
  $("balance").textContent = money(s.balance);
  $("round").textContent = "Раунд №" + s.round;

  const history = $("history");

  history.replaceChildren();

  for(const x of s.history){
    const item = document.createElement("div");

    item.className = "chip " + (
      x >= 5 ? "gold" :
      x >= 2 ? "green" : "purple"
    );

    item.textContent = money(x) + "x";
    history.appendChild(item);
  }

  const list = $("bets");

  list.replaceChildren();

  let total = 0;

  for(const bet of s.bets){
    total += bet.amount;

    const row = document.createElement("div");

    row.className = "betrow" +
      (bet.mine ? " mine" : "");

    const name = document.createElement("span");
    const amount = document.createElement("span");
    const status = document.createElement("span");

    name.textContent = bet.mine
      ? "Ви" : bet.name;

    amount.textContent = money(bet.amount);

    if(bet.out){
      status.textContent = "+" + money(bet.payout);
      status.className = "green";
    }else if(bet.lost){
      status.textContent = "Програш";
      status.className = "red";
    }else{
      status.textContent = "У грі";
      status.className = "purple";
    }

    row.append(name,amount,status);
    list.appendChild(row);
  }

  if(!s.bets.length){
    const empty = document.createElement("p");

    empty.className = "muted center";
    empty.textContent = "Поки немає ставок";

    list.appendChild(empty);
  }

  $("totalBets").textContent = money(total) + " G";

  renderButton();
}

function renderButton(){
  if(!state) return;

  const b = $("action");

  b.className = "primary";
  b.disabled = busy;

  if(state.own?.out){
    b.textContent =
      "✅ ЗАБРАНО " +
      money(state.own.payout) + " G";

    b.disabled = true;

  }else if(state.phase === "waiting"){
    if(state.own){
      b.textContent = "СТАВКУ ПРИЙНЯТО";
      b.disabled = true;
    }else{
      b.textContent = "ЗРОБИТИ СТАВКУ";
    }

  }else if(state.phase === "flying" && state.own){
    b.className = "primary cash";

    b.textContent =
      "ЗАБРАТИ " +
      money(state.own.amount * state.multiplier) +
      " G";

  }else if(state.phase === "crashed"){
    b.textContent = state.own
      ? "💥 СТАВКА ПРОГРАЛА"
      : "НАСТУПНИЙ РАУНД";

    b.disabled = true;

  }else{
    b.textContent = "ОЧІКУВАННЯ РАУНДУ";
    b.disabled = true;
  }
}

async function poll(){
  if(stopped) return;

  let delay = 350;

  try{
    const s = await api("/api/state");
    render(s);

  }catch(error){
    delay = 1500;

    if(error.status === 401){
      const success = await authorize();

      if(!success){
        stopped = true;
        return;
      }

    }else if(error.status === 403){
      stopped = true;

      $("loading").classList.remove("hidden");
      $("loadingText").textContent = error.message;
      return;

    }else{
      $("phase").textContent = "Відновлення зв'язку...";
    }
  }

  setTimeout(poll,delay);
}

$("minus").onclick = ()=>{
  $("amount").value = Math.max(
    1,Number($("amount").value || 1)-10
  );
};

$("plus").onclick = ()=>{
  $("amount").value = Math.min(
    500,Number($("amount").value || 0)+10
  );
};

document.querySelectorAll("[data-bet]")
.forEach(button=>{
  button.onclick = ()=>{
    let value = Number(button.dataset.bet);

    if(value === 500 && state){
      value = Math.min(500,state.balance);
    }

    $("amount").value = Math.max(1,value);
  };
});

$("action").onclick = async ()=>{
  if(!state || busy) return;

  let action;

  if(state.phase === "waiting" && !state.own){
    action = "bet";

  }else if(
    state.phase === "flying" &&
    state.own &&
    !state.own.out
  ){
    action = "cash";

  }else{
    return;
  }

  busy = true;
  renderButton();

  try{
    const result = await api("/api/action",{
      action,
      round:state.round,
      amount:Number($("amount").value)
    });

    toast(result.message);

    tg?.HapticFeedback?.notificationOccurred("success");

    const updated = await api("/api/state");
    render(updated);

  }catch(error){
    toast(error.message);

  }finally{
    busy = false;
    renderButton();
  }
};

// ================= CANVAS =================

const canvas = $("canvas");
const ctx = canvas.getContext("2d");

let width = 0;
let height = 0;

const stars = Array.from({length:75},()=>({
  x:Math.random(),
  y:Math.random(),
  size:Math.random()*1.6+.3
}));

function resize(){
  const dpr = Math.min(window.devicePixelRatio || 1,2);

  width = canvas.clientWidth;
  height = canvas.clientHeight;

  canvas.width = width*dpr;
  canvas.height = height*dpr;

  ctx.setTransform(dpr,0,0,dpr,0,0);
}

resize();

window.addEventListener("resize",resize);

function draw(){
  ctx.clearRect(0,0,width,height);

  const t = performance.now();

  ctx.strokeStyle = "#ffffff08";
  ctx.lineWidth = 1;

  for(let x=0;x<width;x+=35){
    ctx.beginPath();
    ctx.moveTo(x,0);
    ctx.lineTo(x,height);
    ctx.stroke();
  }

  for(let y=0;y<height;y+=35){
    ctx.beginPath();
    ctx.moveTo(0,y);
    ctx.lineTo(width,y);
    ctx.stroke();
  }

  for(const star of stars){
    const alpha = .25 +
      .2*Math.sin(t/700+star.x*100);

    ctx.fillStyle = "rgba(210,200,255,"+alpha+")";

    ctx.beginPath();
    ctx.arc(
      star.x*width,
      star.y*height,
      star.size,
      0,
      Math.PI*2
    );

    ctx.fill();
  }

  if(state){
    const elapsed = Math.max(
      0,(t-stateTime)/1000
    );

    let m = state.multiplier;

    if(state.phase === "flying"){
      m = Math.min(
        10,
        m*Math.exp(Math.min(elapsed,.4)*.205)
      );
    }

    const progress = Math.min(
      .94,
      .08+Math.log(Math.max(1,m))/2.55
    );

    const x = 20+(width-60)*progress;
    const y = height-38-
      (height-85)*Math.pow(progress,1.55);

    const startX = 12;
    const startY = height-28;

    if(state.phase !== "waiting"){
      ctx.beginPath();

      ctx.moveTo(startX,startY);

      ctx.quadraticCurveTo(
        x*.62,
        height-30,
        x,
        y
      );

      ctx.lineWidth = 4;

      ctx.strokeStyle = state.phase === "crashed"
        ? "#ff5277" : "#a46aff";

      ctx.shadowColor = ctx.strokeStyle;
      ctx.shadowBlur = 16;
      ctx.stroke();

      ctx.shadowBlur = 0;

      ctx.lineTo(x,height);
      ctx.lineTo(startX,height);
      ctx.closePath();

      const gradient = ctx.createLinearGradient(
        0,y,0,height
      );

      gradient.addColorStop(0,"#8e50ed55");
      gradient.addColorStop(1,"#8e50ed00");

      ctx.fillStyle = gradient;
      ctx.fill();
    }

    const planeX = state.phase === "waiting"
      ? 42 : x;

    const planeY = state.phase === "waiting"
      ? height-43+Math.sin(t/300)*3 : y;

    ctx.save();
    ctx.translate(planeX,planeY);

    if(state.phase === "crashed"){
      ctx.font = "37px Arial";
      ctx.textAlign = "center";
      ctx.fillText("💥",0,10);

    }else{
      ctx.rotate(-.35);

      ctx.shadowColor = "#ae76ff";
      ctx.shadowBlur = 12;

      ctx.fillStyle = "#ffffff";
      ctx.beginPath();

      ctx.moveTo(25,0);
      ctx.lineTo(6,-5);
      ctx.lineTo(-8,-20);
      ctx.lineTo(-15,-20);
      ctx.lineTo(-7,-4);
      ctx.lineTo(-20,-3);
      ctx.lineTo(-25,-10);
      ctx.lineTo(-30,-10);
      ctx.lineTo(-26,0);
      ctx.lineTo(-30,10);
      ctx.lineTo(-25,10);
      ctx.lineTo(-20,3);
      ctx.lineTo(-7,4);
      ctx.lineTo(-15,20);
      ctx.lineTo(-8,20);
      ctx.lineTo(6,5);

      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = "#8951ff";
      ctx.fillRect(4,-2,10,4);
    }

    ctx.restore();

    const label = $("multiplier");
    const phase = $("phase");

    label.style.color = state.phase === "crashed"
      ? "#ff617d" : "#ffffff";

    if(state.phase === "waiting"){
      const left = Math.max(
        0,state.countdown-elapsed
      );

      label.textContent = left.toFixed(1)+"с";

      phase.textContent = "✈️ До зльоту";

      $("progress").style.width =
        Math.min(100,left/5*100)+"%";

    }else{
      label.textContent = money(m)+"x";

      phase.textContent = state.phase === "crashed"
        ? "💥 ЛІТАК ВПАВ"
        : "Літак у повітрі";

      $("progress").style.width = "0%";
    }
  }

  requestAnimationFrame(draw);
}

draw();

// ================= ADMIN UI =================

async function loadAdmin(id){
  const result = await api("/api/admin/info",{
    id:id || ""
  });

  $("adminTotal").textContent = result.total;
  $("adminOnline").textContent = result.online;

  if(!result.player) return;

  const p = result.player;

  selectedId = p.id;

  $("playerCard").classList.remove("hidden");
  $("logsCard").classList.remove("hidden");

  $("adminPlayerName").textContent =
    "👤 " + p.name;

  $("playerStats").textContent = [
    "🆔 ID: " + p.id,
    "📱 " + (p.username ? "@"+p.username : "Без username"),
    "🪙 Баланс: " + money(p.balance) + " G",
    "🎮 Ігор: " + p.games,
    "🏆 Виграшів: " + p.wins,
    "💥 Програшів: " + p.losses,
    "Статус: " + (
      p.banned ? "🚫 Заблоковано" : "✅ Активний"
    )
  ].join("\n");

  $("logs").replaceChildren();

  const names = {
    give:"➕ Видано",
    take:"➖ Знято",
    ban:"🚫 Блокування",
    unban:"✅ Розблокування"
  };

  for(const log of result.logs){
    const div = document.createElement("div");

    div.className = "log";

    div.textContent =
      names[log.action] +
      (Number(log.amount)
        ? " " + money(log.amount) + " G"
        : "") +
      " • Баланс: " +
      money(log.balance_after) +
      " G • " +
      new Date(log.created_at)
        .toLocaleString("uk-UA");

    $("logs").appendChild(div);
  }

  if(!result.logs.length){
    $("logs").textContent = "Операцій поки немає";
  }
}

$("adminOpen").onclick = async ()=>{
  $("adminPanel").classList.remove("hidden");

  try{
    await loadAdmin();
  }catch(error){
    toast(error.message);
  }
};

$("adminClose").onclick = ()=>{
  $("adminPanel").classList.add("hidden");
};

$("searchButton").onclick = async ()=>{
  if(adminBusy) return;

  const id = $("searchId").value.trim();

  if(!id){
    toast("Введи ID гравця");
    return;
  }

  selectedId = null;

  $("playerCard").classList.add("hidden");
  $("logsCard").classList.add("hidden");

  adminBusy = true;

  try{
    await loadAdmin(id);
  }catch(error){
    toast(error.message);
  }finally{
    adminBusy = false;
  }
};

document.querySelectorAll("[data-admin]")
.forEach(button=>{
  button.onclick = async ()=>{
    if(!selectedId || adminBusy) return;

    const action = button.dataset.admin;
    const amount = Number($("adminAmount").value);

    const names = {
      give:"Видати",
      take:"Забрати",
      ban:"Заблокувати",
      unban:"Розблокувати"
    };

    if(
      ["give","take"].includes(action) &&
      (!Number.isSafeInteger(amount) || amount < 1)
    ){
      toast("Введи кількість голди");
      return;
    }

    const text =
      names[action] +
      (["give","take"].includes(action)
        ? " " + amount + " G"
        : "") +
      " для ID " + selectedId + "?";

    if(!confirm(text)) return;

    adminBusy = true;

    const id = selectedId;

    try{
      const result = await api("/api/admin/action",{
        id,
        action,
        amount,
        requestId:crypto.randomUUID()
      });

      toast(result.message);

      $("adminAmount").value = "";

      await loadAdmin(id);

    }catch(error){
      toast(error.message);
    }finally{
      adminBusy = false;
    }
  };
});

(async ()=>{
  const success = await authorize();

  if(success){
    poll();
  }
})();

</script>
</body>
</html>
`;

// ================= SERVER =================

const server = http.createServer(async (req,res)=>{
  try {
    const url = new URL(
      req.url,
      "http://localhost"
    );

    const path = url.pathname;

    if (req.method === "GET" && path === "/") {
      res.writeHead(200, {
        "Content-Type":"text/html; charset=utf-8",
        "Cache-Control":"no-store",
        "X-Content-Type-Options":"nosniff"
      });

      return res.end(HTML);
    }

    if (req.method === "GET" && path === "/health") {
      await pool.query("SELECT 1");

      return json(res, {
        ok: true,
        database: "connected",
        version: "4.0"
      });
    }

    if (
      req.method === "POST" &&
      path === "/api/login"
    ) {
      const body = await readBody(req);
      const result = await login(body.initData);

      return json(res,result);
    }

    const session = getSession(req);

    if (
      req.method === "GET" &&
      path === "/api/state"
    ) {
      return json(res,await getState(session));
    }

    if (
      req.method === "POST" &&
      path === "/api/action"
    ) {
      const data = await readBody(req);

      return json(
        res,
        await gameAction(session,data)
      );
    }

    if (
      req.method === "POST" &&
      path === "/api/admin/info"
    ) {
      const data = await readBody(req);

      return json(
        res,
        await adminInfo(session,data)
      );
    }

    if (
      req.method === "POST" &&
      path === "/api/admin/action"
    ) {
      const data = await readBody(req);

      return json(
        res,
        await adminAction(session,data)
      );
    }

    return json(res,{
      error:"Сторінку не знайдено"
    },404);

  } catch(error) {
    if (!error.status) {
      console.error("Server error:",error.message);
    }

    if (!res.headersSent) {
      return json(res,{
        error:error.status
          ? error.message
          : "Внутрішня помилка сервера"
      },error.status || 500);
    }

    res.end();
  }
});

async function start() {
  await initDB();
  await updateRound();

  setInterval(()=>{
    updateRound().catch(error=>{
      console.error("Round error:",error.message);
    });
  },100);

  server.listen(PORT,"0.0.0.0",()=>{
    console.log("✅ RiseCrash 4.0 запущено");
    console.log("✅ Telegram авторизація готова");
    console.log("✅ Адмінка готова");
    console.log("✅ Сервер працює на порту",PORT);
  });
}

start().catch(error=>{
  console.error("Startup error:",error.message);
  process.exit(1);
});
