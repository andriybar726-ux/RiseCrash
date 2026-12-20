const http = require("node:http");
const crypto = require("node:crypto");

const PORT = process.env.PORT || 3000;

const MAX_BET = 500;
const MIN_BET = 1;
const START_BALANCE = 1000;

const players = new Map();
const history = [];

let bets = new Map();
let round = 0;
let phase = "waiting";
let startAt = 0;
let crashAt = 0;
let nextAt = 0;
let crashX = 1;
let multiplier = 1;

function money(n) {
  return Math.round(n * 100) / 100;
}

function randomX(min, max) {
  return crypto.randomInt(min, max + 1) / 100;
}

function generateCrash() {
  const r = crypto.randomInt(100);

  if (r < 35) return randomX(101,149);
  if (r < 65) return randomX(150,199);
  if (r < 90) return randomX(200,299);
  if (r < 99) return randomX(300,499);

  return randomX(500,1000);
}

function newRound() {
  round++;
  phase = "waiting";
  multiplier = 1;
  bets = new Map();

  startAt = Date.now() + 5000;

  // Результат не залежить від ставок.
  crashX = generateCrash();

  crashAt =
    startAt + Math.ceil(Math.log(crashX) / 0.205 * 1000);

  nextAt = crashAt + 3000;
}

function tick() {
  const now = Date.now();

  if (phase === "waiting" && now >= startAt) {
    phase = "flying";
  }

  if (phase === "flying") {
    const seconds = (now - startAt) / 1000;

    multiplier = Math.floor(
      Math.exp(seconds * 0.205) * 100
    ) / 100;

    if (now >= crashAt || multiplier >= crashX) {
      phase = "crashed";
      multiplier = crashX;

      history.unshift(crashX);

      if (history.length > 20) {
        history.pop();
      }

      for (const bet of bets.values()) {
        if (!bet.out) {
          bet.lost = true;
        }
      }
    }
  }

  if (phase === "crashed" && now >= nextAt) {
    newRound();
  }
}

newRound();
setInterval(tick, 25);

function getPlayer(req, res) {
  const cookies = req.headers.cookie || "";

  const match = cookies.match(
    /(?:^|;\s*)riseid=([a-f0-9]{48})(?:;|$)/
  );

  let id = match ? match[1] : null;

  if (!id || !players.has(id)) {
    id = crypto.randomBytes(24).toString("hex");

    const secure =
      req.headers["x-forwarded-proto"] === "https";

    res.setHeader(
      "Set-Cookie",
      "riseid=" + id +
      "; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400" +
      (secure ? "; Secure" : "")
    );

    players.set(id, {
      id,
      name: "Player" + crypto.randomInt(1000,9999),
      balance: START_BALANCE,
      lastSeen: Date.now(),
      lastRefill: 0
    });
  }

  const player = players.get(id);
  player.lastSeen = Date.now();

  return player;
}

function publicState(player) {
  tick();

  const now = Date.now();

  let online = 0;

  for (const p of players.values()) {
    if (now - p.lastSeen < 10000) {
      online++;
    }
  }

  const list = Array.from(bets.values()).map(b => ({
    name: b.name,
    amount: b.amount,
    out: b.out,
    lost: b.lost,
    payout: b.payout
  }));

  const own = bets.get(player.id);

  return {
    round,
    phase,
    multiplier,
    online,
    history,
    balance: player.balance,
    name: player.name,
    bets: list,
    own: own ? {
      amount: own.amount,
      out: own.out,
      lost: own.lost,
      payout: own.payout
    } : null,

    countdown: phase === "waiting"
      ? Math.max(0, Math.ceil((startAt-now)/1000))
      : phase === "crashed"
      ? Math.max(0, Math.ceil((nextAt-now)/1000))
      : 0
  };
}

function json(res, data, status = 200) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });

  res.end(JSON.stringify(data));
}

function handleAction(player, body) {
  tick();

  if (body.action === "refill") {
    if (bets.has(player.id) && phase !== "crashed") {
      return {error:"Дочекайся завершення раунду"};
    }

    if (Date.now() - player.lastRefill < 5000) {
      return {error:"Зачекай декілька секунд"};
    }

    player.balance = money(player.balance + 500);
    player.lastRefill = Date.now();

    return {ok:true};
  }

  if (body.round !== round) {
    return {error:"Раунд уже змінився"};
  }

  if (body.action === "bet") {
    if (phase !== "waiting") {
      return {error:"Дочекайся нового раунду"};
    }

    if (bets.has(player.id)) {
      return {error:"Ставку вже прийнято"};
    }

    const amount = body.amount;

    if (!Number.isFinite(amount) ||
        amount < MIN_BET ||
        amount > MAX_BET ||
        amount !== money(amount)) {
      return {error:"Ставка від 1 до 500 G"};
    }

    if (amount > player.balance) {
      return {error:"Недостатньо балансу"};
    }

    player.balance = money(player.balance - amount);

    bets.set(player.id, {
      name: player.name,
      amount,
      out: null,
      payout: 0,
      lost: false
    });

    return {ok:true};
  }

  if (body.action === "cash") {
    const bet = bets.get(player.id);

    if (phase !== "flying") {
      return {error:"Політ уже завершено"};
    }

    if (!bet || bet.out || bet.lost) {
      return {error:"Немає активної ставки"};
    }

    bet.out = multiplier;
    bet.payout = money(bet.amount * multiplier);

    player.balance = money(
      player.balance + bet.payout
    );

    return {
      ok:true,
      payout:bet.payout
    };
  }

  return {error:"Невідома дія"};
}

const HTML = String.raw`
<!DOCTYPE html>
<html lang="uk">
<head>
<meta charset="UTF-8">
<meta name="viewport"
content="width=device-width,initial-scale=1,viewport-fit=cover">

<title>RiseCrash 3.0</title>

<script src="https://telegram.org/js/telegram-web-app.js"></script>

<style>
*{
 box-sizing:border-box;
 -webkit-tap-highlight-color:transparent;
}

body{
 margin:0;
 background:
 radial-gradient(ellipse at top,#29174b,#090a12 50%);
 color:white;
 font-family:Arial,sans-serif;
 min-height:100vh;
 padding:15px;
}

main{
 max-width:510px;
 margin:auto;
}

header,.flex{
 display:flex;
 justify-content:space-between;
 align-items:center;
 gap:8px;
}

header{
 padding:9px 0 20px;
}

.logo{
 font-size:26px;
 font-weight:1000;
 letter-spacing:-1px;
}

.logo b{color:#ba82ff}

.profile{
 background:#211e35;
 padding:11px 14px;
 border-radius:25px;
 font-size:13px;
 border:1px solid #39314e;
}

.wallet{
 padding:20px;
 background:
 radial-gradient(circle at right,#7337aa55,transparent),
 linear-gradient(120deg,#392164,#211932);
 border-radius:23px;
 border:1px solid #64458d;
}

.label{
 color:#b6b2ce;
 font-size:12px;
 font-weight:bold;
}

.balance{
 font-size:35px;
 font-weight:900;
 margin:14px 0 17px;
}

.gold{color:#ffd365}

.demo{
 background:#ffffff12;
 padding:7px 10px;
 font-size:10px;
 border-radius:20px;
 color:#d7baff;
}

button{
 flex:1;
 background:#282940;
 border:none;
 color:white;
 padding:14px 8px;
 border-radius:13px;
 font-size:14px;
 font-weight:800;
 cursor:pointer;
 transition:transform .15s;
}

button:active{
 transform:scale(.96);
}

button:disabled{
 opacity:.55;
}

.purple{
 background:linear-gradient(115deg,#7840f3,#aa62ff);
}

.glass{
 background:#ffffff13;
 border:1px solid #ffffff15;
}

.title{
 margin:20px 0 13px;
 font-size:20px;
 font-weight:900;
}

.online{
 color:#46edac;
 background:#35e49b15;
 border-radius:20px;
 font-size:12px;
 padding:8px 12px;
}

#history{
 display:flex;
 gap:7px;
 overflow:auto;
 scrollbar-width:none;
 margin-bottom:12px;
 min-height:32px;
}

.chip{
 padding:8px 12px;
 border-radius:10px;
 font-size:13px;
 font-weight:bold;
 white-space:nowrap;
}

.low{
 color:#70baff;
 background:#2486e329;
}

.mid{
 color:#c589ff;
 background:#9b4aff29;
}

.high{
 color:#ffd365;
 background:#ffb73229;
}

.game{
 height:290px;
 position:relative;
 overflow:hidden;
 border-radius:22px;
 background:
 radial-gradient(ellipse at bottom left,#351668,#121326 68%);
 border:1px solid #383451;
}

canvas{
 position:absolute;
 width:100%;
 height:100%;
 inset:0;
}

#round{
 position:absolute;
 top:14px;
 left:15px;
 font-size:11px;
 color:#aca7cc;
}

#badge{
 position:absolute;
 top:13px;
 right:13px;
 color:#cfafff;
 font-size:11px;
 background:#ffffff0e;
 padding:7px;
 border-radius:9px;
}

.center{
 position:absolute;
 width:100%;
 text-align:center;
 top:31%;
 pointer-events:none;
}

#mult{
 font-size:clamp(47px,14vw,68px);
 font-weight:1000;
 letter-spacing:-2px;
 text-shadow:0 0 28px #a064ff80;
 font-variant-numeric:tabular-nums;
}

#status{
 color:#c8c1e0;
 font-size:14px;
 margin-top:8px;
}

#plane{
 position:absolute;
 width:56px;
 height:56px;
 pointer-events:none;
 filter:drop-shadow(0 0 12px #b765ff);
 transform:translate(-50%,-50%);
}

#explosion{
 position:absolute;
 font-size:42px;
 transform:translate(-50%,-50%);
 display:none;
}

.card{
 margin-top:14px;
 background:#161727;
 border:1px solid #2c2d43;
 border-radius:21px;
 padding:16px;
}

.betbox{
 display:flex;
 align-items:center;
 gap:6px;
 margin:12px 0;
 background:#0c0d19;
 padding:6px;
 border-radius:15px;
 border:1px solid #34344d;
}

.betbox button{
 flex:0 0 47px;
 font-size:20px;
}

input{
 background:transparent;
 border:none;
 color:white;
 width:100%;
 min-width:0;
 text-align:center;
 font-size:23px;
 font-weight:800;
 outline:none;
}

.quick button{
 padding:12px 4px;
 font-size:12px;
}

#action{
 width:100%;
 margin-top:14px;
 padding:20px 7px;
 font-size:17px;
 background:linear-gradient(120deg,#7436ec,#b264ff);
 box-shadow:0 5px 25px #9a4dff25;
}

#action.take{
 background:linear-gradient(120deg,#0a9e65,#29d99a);
 box-shadow:0 5px 24px #20dc9030;
}

#action.wait{
 background:#303147;
 box-shadow:none;
}

.betHeader{
 font-size:17px;
 font-weight:bold;
 margin-bottom:13px;
}

.table{
 display:grid;
 grid-template-columns:1.2fr .9fr 1fr;
 gap:5px;
 padding:13px 0;
 align-items:center;
 border-bottom:1px solid #292a40;
 font-size:13px;
}

.table span:last-child{
 text-align:right;
}

.table.head{
 color:#8f94b2;
 font-size:11px;
}

.win{color:#45eda6}
.loss{color:#ff5e78}
.flying{color:#bb8aff}

#message{
 margin-top:10px;
 color:#c4b2ff;
 font-size:13px;
 text-align:center;
 min-height:16px;
}

#toast{
 display:none;
 position:fixed;
 bottom:20px;
 left:50%;
 transform:translateX(-50%);
 background:#332c4f;
 padding:15px 20px;
 border-radius:15px;
 font-size:14px;
 z-index:100;
 width:max-content;
 max-width:90%;
 box-shadow:0 10px 30px #0008;
}

footer{
 padding:20px 0;
 text-align:center;
 color:#8185a2;
 font-size:11px;
 line-height:1.8;
}

footer button{
 font-size:12px;
 padding:10px 15px;
 margin-top:8px;
}

@media(max-width:360px){
 body{padding:10px}
 .game{height:250px}
 .balance{font-size:30px}
 .logo{font-size:22px}
}
</style>
</head>

<body>
<main>

<header>
 <div class="logo">⚡ Rise<b>Crash</b></div>
 <div class="profile">👤 <span id="name">...</span></div>
</header>

<div class="wallet">
 <div class="flex">
  <div class="label">ВАШ БАЛАНС</div>
  <div class="demo">DEMO</div>
 </div>

 <div class="balance">
  <span id="balance">0.00</span>
  <span class="gold">G</span>
 </div>

 <div class="flex">
  <button class="purple" onclick="refill()">
   ＋ Поповнити
  </button>

  <button class="glass"
   onclick="toast('Виведення недоступне у демоверсії')">
   ↗ Вивести
  </button>
 </div>
</div>

<div class="flex">
 <div class="title">✈️ CRASH</div>
 <div class="online">
  ● Онлайн: <span id="online">0</span>
 </div>
</div>

<div id="history"></div>

<div class="game" id="game">

 <canvas id="canvas"></canvas>

 <div id="round">РАУНД #0</div>
 <div id="badge">CONNECTING</div>

 <div class="center">
  <div id="mult">1.00x</div>
  <div id="status">Підключення до сервера...</div>
 </div>

 <div id="plane">
  <svg viewBox="0 0 64 64">
   <defs>
    <linearGradient id="paint">
     <stop offset="0%" stop-color="#8742f5"/>
     <stop offset="100%" stop-color="#ffffff"/>
    </linearGradient>
   </defs>

   <path d="M17 27 L0 32 L17 37 Z"
    fill="#ff962f"/>

   <path d="M17 29 L6 32 L17 35 Z"
    fill="#fff38b"/>

   <path d="M46 28 L25 6 L17 6 L27 29 Z"
    fill="#b679ff"/>

   <path d="M46 36 L25 58 L17 58 L27 35 Z"
    fill="#743bee"/>

   <path d="M20 29 L9 17 L4 17 L11 32
    L4 47 L9 47 L20 35 Z"
    fill="#aa65ff"/>

   <path d="M11 27 L44 25 Q59 25 63 32
    Q59 39 44 39 L11 37 Z"
    fill="url(#paint)"/>

   <path d="M45 26 Q55 26 58 31 L45 31 Z"
    fill="#312057"/>

   <circle cx="35" cy="32" r="2" fill="#6a36b0"/>
   <circle cx="28" cy="32" r="2" fill="#6a36b0"/>
   <circle cx="21" cy="32" r="2" fill="#6a36b0"/>
  </svg>
 </div>

 <div id="explosion">💥</div>
</div>

<div class="card">

 <div class="flex">
  <span class="label">СУМА СТАВКИ</span>
  <span class="label">MAX 500 G</span>
 </div>

 <div class="betbox">
  <button onclick="changeBet(.5)">−</button>

  <input id="bet" type="number"
   value="50" min="1" max="500" step="1">

  <button onclick="changeBet(2)">+</button>
 </div>

 <div class="flex quick">
  <button onclick="setBet(10)">10</button>
  <button onclick="setBet(25)">25</button>
  <button onclick="setBet(50)">50</button>
  <button onclick="setBet(100)">100</button>
  <button onclick="setBet(250)">250</button>
  <button onclick="setBet(500)">MAX</button>
 </div>

 <button id="action" onclick="action()" disabled>
  ПІДКЛЮЧЕННЯ...
 </button>

 <div id="message"></div>
</div>

<div class="card">

 <div class="flex betHeader">
  <span>👥 Гравці</span>
  <span id="count">0 ставок</span>
 </div>

 <div class="flex">
  <span class="label">Загальна сума</span>
  <strong class="gold" id="total">0 G</strong>
 </div>

 <div class="table head">
  <span>Гравець</span>
  <span>Ставка</span>
  <span>Результат</span>
 </div>

 <div id="players"></div>
</div>

<footer>
 RiseCrash 3.0 • Multiplayer Demo<br>
 Віртуальна валюта без реальної вартості<br>
 <button onclick="rules()">ⓘ Правила гри</button>
</footer>

</main>

<div id="toast"></div>

<script>
const $ = id => document.getElementById(id);

const tg = window.Telegram?.WebApp;

try {
 tg?.ready();
 tg?.expand();
} catch(e){}

let state = null;
let busy = false;
let connected = false;
let toastTimer;
let displayedProgress = 0;
let previousRound = 0;
let previousPhase = "";

function toast(text) {
 $("toast").textContent = text;
 $("toast").style.display = "block";

 clearTimeout(toastTimer);

 toastTimer = setTimeout(()=>{
  $("toast").style.display = "none";
 },2400);
}

function fmt(n) {
 return Number(n).toFixed(2);
}

function setBet(n) {
 if (!state || state.own) return;

 $("bet").value = Math.min(
  500,
  state.balance,
  Math.max(1,n)
 ).toFixed(2);
}

function changeBet(k) {
 const n = Number($("bet").value);

 if (Number.isFinite(n)) {
  setBet(n*k);
 }
}

async function send(action,amount) {
 if (busy || !state || !connected) return;

 busy = true;
 $("action").disabled = true;

 try {
  const response = await fetch("/api/action",{
   method:"POST",
   headers:{
    "Content-Type":"application/json"
   },
   body:JSON.stringify({
    action:action,
    amount:amount,
    round:state.round
   })
  });

  const result = await response.json();

  if (result.error) {
   toast(result.error);
  } else if (result.payout) {
   toast("Забрано "+fmt(result.payout)+" G");

   try {
    tg?.HapticFeedback?.notificationOccurred("success");
   } catch(e){}
  } else if (action==="bet") {
   toast("Ставку прийнято");
  } else if (action==="refill") {
   toast("Додано 500 тестових G");
  }

 } catch(e) {
  toast("Помилка з'єднання");
 } finally {
  busy = false;
 }
}

function action() {
 if (!state || busy) return;

 if (state.phase==="waiting" && !state.own) {
  const amount = Number($("bet").value);

  if (!Number.isFinite(amount) ||
      amount<1 || amount>500) {
   toast("Ставка від 1 до 500 G");
   return;
  }

  send("bet",amount);
 }

 if (state.phase==="flying" &&
     state.own &&
     !state.own.out) {
  send("cash");
 }
}

function refill() {
 if (confirm("Додати 500 тестових G?")) {
  send("refill");
 }
}

function render() {
 const s = state;
 const btn = $("action");

 $("balance").textContent = fmt(s.balance);
 $("name").textContent = s.name;
 $("online").textContent = s.online;
 $("round").textContent = "РАУНД #"+s.round;

 if (previousRound!==s.round) {
  displayedProgress = 0;
  previousRound = s.round;
 }

 $("bet").disabled = Boolean(s.own);

 $("history").replaceChildren();

 for (const x of s.history) {
  const item = document.createElement("span");

  item.className = "chip "+
   (x<2?"low":x<5?"mid":"high");

  item.textContent = fmt(x)+"x";
  $("history").append(item);
 }

 if (!s.history.length) {
  const item = document.createElement("span");
  item.className = "chip mid";
  item.textContent = "Перший раунд";
  $("history").append(item);
 }

 btn.className = "";
 btn.disabled = false;

 if (s.phase==="waiting") {

  $("mult").textContent = s.countdown;
  $("mult").style.color = "#c18aff";
  $("status").textContent = "До початку польоту";
  $("badge").textContent = "СТАВКИ";

  if (s.own) {
   btn.textContent = "СТАВКУ ПРИЙНЯТО";
   btn.className = "wait";
   btn.disabled = true;
  } else {
   btn.textContent = "ЗРОБИТИ СТАВКУ";
  }

 } else if (s.phase==="flying") {

  $("mult").textContent = fmt(s.multiplier)+"x";

  $("mult").style.color =
   s.multiplier>=5?"#ffd365":
   s.multiplier>=2?"#c885ff":"white";

  $("status").textContent = "Літачок набирає висоту";
  $("badge").textContent = "У ПОЛЬОТІ";

  if (s.own && !s.own.out) {
   btn.textContent =
    "ЗАБРАТИ "+fmt(s.own.amount*s.multiplier)+" G";

   btn.className = "take";

  } else if (s.own && s.own.out) {
   btn.textContent = "ЗАБРАНО "+fmt(s.own.payout)+" G";
   btn.className = "wait";
   btn.disabled = true;

  } else {
   btn.textContent = "ОЧІКУЙ НОВОГО РАУНДУ";
   btn.className = "wait";
   btn.disabled = true;
  }

 } else {

  $("mult").textContent = fmt(s.multiplier)+"x";
  $("mult").style.color = "#ff5274";

  $("status").textContent =
   "💥 Падіння! Новий раунд через "+s.countdown+" с";

  $("badge").textContent = "CRASH";

  btn.className = "wait";
  btn.disabled = true;

  if (s.own && s.own.lost) {
   btn.textContent = "ВТРАЧЕНО "+fmt(s.own.amount)+" G";

   if (previousPhase!=="crashed") {
    try {
     tg?.HapticFeedback?.notificationOccurred("error");
    } catch(e){}
   }

  } else if (s.own && s.own.out) {
   btn.textContent = "ЗАБРАНО "+fmt(s.own.payout)+" G";
  } else {
   btn.textContent = "НАСТУПНИЙ РАУНД";
  }
 }

 if (busy || !connected) {
  btn.disabled = true;
 }

 previousPhase = s.phase;

 $("message").textContent =
  s.own
  ? "Твоя ставка: "+fmt(s.own.amount)+" G"
  : "Одна ставка на раунд • до 500 G";

 $("count").textContent = s.bets.length+" ставок";

 let total = 0;

 $("players").replaceChildren();

 for (const bet of s.bets) {
  total += bet.amount;

  const row = document.createElement("div");
  row.className = "table";

  const name = document.createElement("span");
  const amount = document.createElement("span");
  const result = document.createElement("span");

  name.textContent = bet.name;
  amount.textContent = fmt(bet.amount)+" G";

  if (bet.out) {
   result.className = "win";
   result.textContent = "✓ "+fmt(bet.out)+"x";
  } else if (bet.lost) {
   result.className = "loss";
   result.textContent = "Програш";
  } else {
   result.className = "flying";

   result.textContent =
    s.phase==="waiting"?"Очікує":"✈️ Летить";
  }

  row.append(name,amount,result);
  $("players").append(row);
 }

 $("total").textContent = fmt(total)+" G";

 if (!s.bets.length) {
  const empty = document.createElement("div");

  empty.style.cssText =
   "color:#888eae;text-align:center;padding:20px;font-size:13px";

  empty.textContent = "Поки що немає ставок";

  $("players").append(empty);
 }
}

async function sync() {
 try {
  const response = await fetch("/api/state",{
   cache:"no-store"
  });

  if (!response.ok) throw new Error();

  state = await response.json();
  connected = true;

  render();

 } catch(e) {
  connected = false;

  $("status").textContent = "Відновлення з'єднання...";
  $("action").disabled = true;
  $("badge").textContent = "OFFLINE";
 }

 setTimeout(sync,connected?180:1500);
}

const canvas = $("canvas");
const ctx = canvas.getContext("2d");

let W,H;
let stars = [];

function resize() {
 W = $("game").clientWidth;
 H = $("game").clientHeight;

 const dpr = Math.min(window.devicePixelRatio||1,2);

 canvas.width = W*dpr;
 canvas.height = H*dpr;

 ctx.setTransform(dpr,0,0,dpr,0,0);

 stars = Array.from({length:65},()=>({
  x:Math.random()*W,
  y:Math.random()*H,
  r:Math.random()*1.5+.25,
  speed:Math.random()*.3+.08
 }));
}

window.addEventListener("resize",resize);
resize();

function position(p) {
 const t = 1-Math.pow(1-p,2);

 return {
  x:W*(.09+.8*t),
  y:H*(.84-.68*Math.pow(t,1.7))
 };
}

function path(p) {
 const start = position(0);

 ctx.beginPath();
 ctx.moveTo(start.x,start.y);

 for (let i=1;i<=100;i++) {
  const point = position(p*i/100);
  ctx.lineTo(point.x,point.y);
 }
}

function draw() {
 ctx.clearRect(0,0,W,H);

 ctx.fillStyle = "#c6adff80";

 for (const star of stars) {
  star.x -= star.speed;

  if (star.x<0) {
   star.x=W;
   star.y=Math.random()*H;
  }

  ctx.beginPath();
  ctx.arc(star.x,star.y,star.r,0,Math.PI*2);
  ctx.fill();
 }

 ctx.strokeStyle = "#ffffff0d";
 ctx.lineWidth = 1;

 for (let i=0;i<9;i++) {
  ctx.beginPath();
  ctx.moveTo(i*W/8,0);
  ctx.lineTo(i*W/8,H);
  ctx.stroke();
 }

 for (let i=0;i<8;i++) {
  ctx.beginPath();
  ctx.moveTo(0,i*H/7);
  ctx.lineTo(W,i*H/7);
  ctx.stroke();
 }

 if (!state) {
  requestAnimationFrame(draw);
  return;
 }

 const crashed = state.phase==="crashed";

 const target = state.phase==="waiting"
  ?0
  :Math.min(1,Math.log(state.multiplier)/Math.log(10));

 if (state.phase==="waiting") {
  displayedProgress=0;
 } else {
  displayedProgress +=
   (target-displayedProgress)*(crashed?.45:.18);
 }

 const p = displayedProgress;
 const pos = position(p);
 const start = position(0);

 if (p>0) {
  ctx.save();

  path(p);
  ctx.lineTo(pos.x,H);
  ctx.lineTo(start.x,H);
  ctx.closePath();

  const gradient = ctx.createLinearGradient(
   0,pos.y,0,H
  );

  gradient.addColorStop(
   0,crashed?"#ff426e70":"#ae58ff85"
  );

  gradient.addColorStop(
   1,crashed?"#ff426e00":"#7e3dff03"
  );

  ctx.fillStyle = gradient;
  ctx.fill();

  path(p);

  ctx.strokeStyle = crashed?"#ff4566":"#a55aff";
  ctx.lineWidth = 5;
  ctx.lineCap = "round";
  ctx.shadowColor = ctx.strokeStyle;
  ctx.shadowBlur = 20;
  ctx.stroke();

  path(p);

  ctx.strokeStyle = crashed?"#ffabbc":"#ecd2ff";
  ctx.lineWidth = 1.5;
  ctx.shadowBlur = 6;
  ctx.stroke();

  ctx.restore();
 }

 const next = position(Math.min(1,p+.002));

 const angle = Math.atan2(
  next.y-pos.y,
  next.x-pos.x
 )*180/Math.PI;

 const wiggle = Math.sin(performance.now()/150)*1.8;

 $("plane").style.left = pos.x+"px";
 $("plane").style.top = (pos.y+wiggle)+"px";

 $("plane").style.transform =
  "translate(-50%,-50%) rotate("+(angle-5)+"deg)";

 $("plane").style.display = crashed?"none":"block";

 $("explosion").style.left = pos.x+"px";
 $("explosion").style.top = pos.y+"px";
 $("explosion").style.display = crashed?"block":"none";

 requestAnimationFrame(draw);
}

function rules() {
 alert(
  "RiseCrash 3.0 — DEMO\n\n"+
  "Одна спільна гра для всіх.\n"+
  "Ставки від 1 до 500 G.\n"+
  "Приймання ставок: 5 секунд.\n\n"+
  "Імовірності падіння:\n"+
  "1.01–1.49x: 35%\n"+
  "1.50–1.99x: 30%\n"+
  "2.00–2.99x: 25%\n"+
  "3.00–4.99x: 9%\n"+
  "5.00–10.00x: 1%\n\n"+
  "Виграш фіксується в момент отримання "+
  "команди сервером до падіння.\n\n"+
  "Виключно тестові бали без реальної вартості."
 );
}

sync();
requestAnimationFrame(draw);
</script>
</body>
</html>
`;

const server = http.createServer(async (req,res)=>{
  try {
    const url = new URL(req.url,"http://localhost");

    if (req.method==="GET" && url.pathname==="/") {
      res.writeHead(200,{
        "Content-Type":"text/html; charset=utf-8",
        "Cache-Control":"no-store"
      });

      res.end(HTML);
      return;
    }

    if (req.method==="GET" && url.pathname==="/health") {
      return json(res,{ok:true});
    }

    if (req.method==="GET" &&
        url.pathname==="/api/state") {
      const player = getPlayer(req,res);

      return json(res,publicState(player));
    }

    if (req.method==="POST" &&
        url.pathname==="/api/action") {

      const type = req.headers["content-type"] || "";

      if (!type.startsWith("application/json")) {
        return json(res,{error:"Некоректний запит"},415);
      }

      let raw = "";

      for await (const chunk of req) {
        raw += chunk;

        if (raw.length>1500) {
          return json(res,{error:"Завеликий запит"},413);
        }
      }

      let body;

      try {
        body = JSON.parse(raw);
      } catch {
        return json(res,{error:"Некоректні дані"},400);
      }

      if (!body || typeof body!=="object") {
        return json(res,{error:"Некоректні дані"},400);
      }

      const player = getPlayer(req,res);

      return json(res,handleAction(player,body));
    }

    res.writeHead(404);
    res.end("Not found");

  } catch(error) {
    console.error(error);

    if (!res.headersSent) {
      json(res,{error:"Помилка сервера"},500);
    } else {
      res.end();
    }
  }
});

// Видалення неактивних демонстраційних профілів.
setInterval(()=>{
  const now = Date.now();

  for (const [id,p] of players) {
    if (now-p.lastSeen>86400000 && !bets.has(id)) {
      players.delete(id);
    }
  }
},60000);

server.listen(PORT,"0.0.0.0",()=>{
  console.log("RiseCrash 3.0 запущено на порту "+PORT);
});
