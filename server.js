const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const Database = require("better-sqlite3");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });
const dbPath = process.env.DB_PATH || path.join(__dirname, "world.db");
const db = new Database(dbPath);
app.use(express.static(path.join(__dirname, "public")));

const WORLD = { width: 4800, height: 3200 };
db.exec(`
  CREATE TABLE IF NOT EXISTS players (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, x REAL NOT NULL, y REAL NOT NULL,
    hp INTEGER NOT NULL DEFAULT 100, hunger REAL NOT NULL DEFAULT 100,
    thirst REAL NOT NULL DEFAULT 100, inventory TEXT NOT NULL DEFAULT '[]', equipped TEXT NOT NULL DEFAULT 'มือเปล่า'
  );
  CREATE TABLE IF NOT EXISTS world_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

try { db.exec("ALTER TABLE players ADD COLUMN equipped TEXT NOT NULL DEFAULT 'มือเปล่า'"); } catch (_) {}
const rand = (min, max) => min + Math.random() * (max - min);
const ITEM_CATALOG = {
  'น้ำดื่ม': {icon:'💧',kind:'drink',weight:0.5}, 'อาหารกระป๋อง': {icon:'🥫',kind:'food',weight:0.6},
  'ผ้าพันแผล': {icon:'🩹',kind:'medical',weight:0.2}, 'ไม้': {icon:'🪵',kind:'material',weight:1.0},
  'ยาแก้ปวด': {icon:'💊',kind:'medical',weight:0.1}, 'แบตเตอรี่': {icon:'🔋',kind:'material',weight:0.3},
  'มีด': {icon:'🔪',kind:'weapon',weight:0.8,damage:24,range:62},
  'ไม้เบสบอล': {icon:'🏏',kind:'weapon',weight:1.8,damage:34,range:76},
  'กระสุน': {icon:'🟡',kind:'ammo',weight:0.02}
};
function makeItem(type) { return {type, ...(ITEM_CATALOG[type] || {icon:'📦',kind:'material',weight:0.5})}; }
function normalizeInventory(items) { return (Array.isArray(items) ? items : []).map(x => typeof x === 'string' ? makeItem(x) : x); }

const zones = [
  { name: "ตัวเมืองร้าง", x: 180, y: 180, w: 1450, h: 1250, count: 95 },
  { name: "ชุมชนและหมู่บ้าน", x: 1600, y: 500, w: 1050, h: 1150, count: 48 },
  { name: "นิคมอุตสาหกรรม", x: 2800, y: 250, w: 1050, h: 1350, count: 58 },
  { name: "ป่าและชนบท", x: 3650, y: 1750, w: 950, h: 1100, count: 35 }
];
const lootTypes = Object.keys(ITEM_CATALOG);
function makeWorld() {
  const zombies = [];
  let n = 0;
  for (const zone of zones) for (let i = 0; i < zone.count; i++) {
    zombies.push({ id: "z" + n++, x: rand(zone.x, zone.x + zone.w), y: rand(zone.y, zone.y + zone.h), hp: 40, speed: rand(0.28, 0.62), zone: zone.name });
  }
  const loot = [];
  for (let i = 0; i < 170; i++) {
    const zone = zones[Math.floor(Math.random() * zones.length)];
    const type = lootTypes[Math.floor(Math.random() * lootTypes.length)];
    loot.push({ id: "l" + i, x: rand(zone.x, zone.x + zone.w), y: rand(zone.y, zone.y + zone.h), ...makeItem(type) });
  }
  return { version: 3, zombies, loot };
}
const storedWorld = db.prepare("SELECT value FROM world_state WHERE key='huge_world_v1'").get();
let world = storedWorld ? JSON.parse(storedWorld.value) : makeWorld();
if (world.version !== 3) world = makeWorld();
const players = new Map();
const savePlayer = db.prepare(`INSERT INTO players(id,name,x,y,hp,hunger,thirst,inventory,equipped)
 VALUES(@id,@name,@x,@y,@hp,@hunger,@thirst,@inventory,@equipped)
 ON CONFLICT(id) DO UPDATE SET name=excluded.name,x=excluded.x,y=excluded.y,
 hp=excluded.hp,hunger=excluded.hunger,thirst=excluded.thirst,inventory=excluded.inventory,equipped=excluded.equipped`);
const getPlayer = db.prepare("SELECT * FROM players WHERE id=?");
const saveWorld = db.prepare("INSERT INTO world_state(key,value) VALUES('huge_world_v1',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");

function publicState() {
  return {
    world: WORLD,
    players: [...players.values()].map(p => ({ id:p.id, name:p.name, x:p.x, y:p.y, hp:p.hp, hunger:p.hunger, thirst:p.thirst, inventory:p.inventory, equipped:p.equipped })),
    zombies: world.zombies,
    loot: world.loot
  };
}

io.on("connection", socket => {
  socket.on("join", payload => {
    const name = String(payload?.name || "ผู้รอดชีวิต").slice(0, 18);
    const token = String(payload?.token || socket.id).slice(0, 80);
    const old = getPlayer.get(token);
    const p = {
      id: token, socketId: socket.id, name,
      x: old?.x ?? 760 + rand(-60, 60), y: old?.y ?? 720 + rand(-60, 60),
      hp: old?.hp ?? 100, hunger: old?.hunger ?? 100, thirst: old?.thirst ?? 100,
      inventory: normalizeInventory(old ? JSON.parse(old.inventory) : []), equipped: old?.equipped || 'มือเปล่า', lastAttack:0
    };
    players.set(socket.id, p);
    socket.emit("joined", { id:socket.id, player:p, state:publicState() });
    io.emit("state", publicState());
  });

  socket.on("move", input => {
    const p = players.get(socket.id);
    if (!p) return;
    const dx = Math.max(-1, Math.min(1, Number(input?.dx) || 0));
    const dy = Math.max(-1, Math.min(1, Number(input?.dy) || 0));
    const len = Math.hypot(dx, dy) || 1;
    p.x = Math.max(20, Math.min(WORLD.width - 20, p.x + dx / len * 3.2));
    p.y = Math.max(20, Math.min(WORLD.height - 20, p.y + dy / len * 3.2));
  });

  socket.on("loot", lootId => {
    const p = players.get(socket.id);
    const item = world.loot.find(x => x.id === lootId);
    if (!p || !item || Math.hypot(p.x-item.x, p.y-item.y) > 52) return;
    p.inventory.push(makeItem(item.type));
    world.loot = world.loot.filter(x => x.id !== lootId);
    socket.emit("notice", `เก็บ ${item.type} แล้ว`);
    io.emit("state", publicState());
  });

  socket.on("equip", itemType => {
    const p = players.get(socket.id);
    if (!p) return;
    if (itemType === "มือเปล่า") { p.equipped = "มือเปล่า"; socket.emit("notice", "เปลี่ยนเป็นมือเปล่า"); return; }
    const item = p.inventory.find(x => x.type === itemType && x.kind === "weapon");
    if (!item) return socket.emit("notice", "ไม่มีอาวุธชนิดนี้ในกระเป๋า");
    p.equipped = itemType;
    socket.emit("notice", `ติดตั้ง ${itemType} แล้ว`);
  });

  socket.on("useItem", itemType => {
    const p = players.get(socket.id);
    if (!p) return;
    const index = p.inventory.findIndex(x => x.type === itemType);
    if (index < 0) return;
    const item = p.inventory[index];
    if (item.kind === "food") p.hunger = Math.min(100, p.hunger + 32);
    else if (item.kind === "drink") p.thirst = Math.min(100, p.thirst + 38);
    else if (item.type === "ผ้าพันแผล") p.hp = Math.min(100, p.hp + 28);
    else if (item.type === "ยาแก้ปวด") p.hp = Math.min(100, p.hp + 12);
    else return socket.emit("notice", "ไอเทมนี้ยังใช้ไม่ได้");
    p.inventory.splice(index, 1);
    socket.emit("notice", `ใช้ ${itemType} แล้ว`);
    io.emit("state", publicState());
  });

  socket.on("attack", aim => {
    const p = players.get(socket.id);
    if (!p || p.hp <= 0) return;
    const now = Date.now();
    if (now - (p.lastAttack || 0) < 520) return;
    p.lastAttack = now;
    const angle = Number.isFinite(Number(aim?.angle)) ? Number(aim.angle) : 0;
    const weapon = p.inventory.find(x => x.type === p.equipped && x.kind === "weapon");
    const range = weapon?.range || 48;
    const damage = weapon?.damage || 10;
    const target = world.zombies
      .map(z => ({z, d:Math.hypot(z.x-p.x,z.y-p.y), a:Math.atan2(z.y-p.y,z.x-p.x)}))
      .filter(v => v.d <= range && Math.abs(Math.atan2(Math.sin(v.a-angle),Math.cos(v.a-angle))) < 1.15)
      .sort((a,b)=>a.d-b.d)[0];
    if (!target) { socket.emit("notice", "โจมตีไม่โดนเป้าหมาย"); return; }
    target.z.hp -= damage;
    if (target.z.hp <= 0) {
      world.zombies = world.zombies.filter(z => z.id !== target.z.id);
      socket.emit("notice", "กำจัดซอมบี้ได้แล้ว!");
    } else socket.emit("notice", `โจมตีโดนซอมบี้ (-${damage} HP)`);
    io.emit("state", publicState());
  });

  socket.on("disconnect", () => {
    const p = players.get(socket.id);
    if (p) savePlayer.run({ ...p, inventory:JSON.stringify(p.inventory), equipped:p.equipped || 'มือเปล่า' });
    players.delete(socket.id);
    io.emit("state", publicState());
  });
});

let lastWorldSave = 0, lastPlayerSave = 0;
setInterval(() => {
  for (const z of world.zombies) {
    let target = null, best = Infinity;
    for (const p of players.values()) {
      const d = Math.hypot(p.x-z.x, p.y-z.y);
      if (d < best) { best = d; target = p; }
    }
    if (target && best < 620 && best > 19) {
      z.x += (target.x-z.x) / best * z.speed;
      z.y += (target.y-z.y) / best * z.speed;
    }
    if (target && best < 22 && target.hp > 0) target.hp = Math.max(0, target.hp - 0.16);
  }
  for (const p of players.values()) {
    p.hunger = Math.max(0, p.hunger - 0.002);
    p.thirst = Math.max(0, p.thirst - 0.004);
  }
  const now = Date.now();
  if (now - lastPlayerSave >= 1000) {
    for (const p of players.values()) savePlayer.run({ ...p, inventory:JSON.stringify(p.inventory), equipped:p.equipped || 'มือเปล่า' });
    lastPlayerSave = now;
  }
  if (now - lastWorldSave >= 3000) { saveWorld.run(JSON.stringify(world)); lastWorldSave = now; }
  io.emit("state", publicState());
}, 100);

const PORT = process.env.PORT || 3000;
server.listen(PORT, "0.0.0.0", () => console.log(`ZOMBIE THAILAND running on port ${PORT}`));
