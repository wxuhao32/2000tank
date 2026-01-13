const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 3000;

const GRID = 32;
const TILE_SIZE = 16;
const CANVAS_SIZE = GRID * TILE_SIZE;

const TILE = { EMPTY:0, BRICK:1, WATER:2, GRASS:3 };

const MAX_PLAYERS = 4;
const TARGET_SCORE = 15;

const TICK_HZ = 60;
const SNAP_HZ = 20;
const DT = 1 / TICK_HZ;

const MOVE_SPEED = 92;      // px/s
const TANK_HALF = 10;       // AABB half-size (px)
const BULLET_SPEED = 255;   // px/s
const BULLET_DAMAGE = 34;
const FIRE_COOLDOWN = 0.28; // seconds
const RESPAWN_TIME = 2.5;   // seconds

const PLAYER_MAX_HEALTH = 136; // >= 4 hits to kill with BULLET_DAMAGE=34

const app = express();
app.use(express.static(path.join(__dirname, "..", "public"), {
  setHeaders(res, filePath){
    // basic hardening
    if (filePath.endsWith(".js")) res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  }
}));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true, credentials: true },
  transports: ["websocket", "polling"]
});

server.listen(PORT, () => {
  console.log(`Server listening on :${PORT}`);
});

/* ────────────────────────────────────────────────────────────
 * Utilities
 * ──────────────────────────────────────────────────────────── */
function clamp(v,a,b){ return Math.max(a, Math.min(b, v)); }
function nowMs(){ return Date.now(); }

function safeName(s){
  s = String(s || "玩家").trim().slice(0,16);
  if (!s) s = "玩家";
  // strip control chars
  s = s.replace(/[\u0000-\u001f\u007f]/g, "");
  return s || "玩家";
}

function makeRng(seedStr){
  // 32-bit hash -> LCG
  let h = 2166136261 >>> 0;
  for (let i=0;i<seedStr.length;i++){
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  let s = (h ^ 0x9e3779b9) >>> 0;
  return function rng(){
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function genRoomId(){
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i=0;i<4;i++){
    out += alphabet[(Math.random()*alphabet.length)|0];
  }
  return out;
}

function idx(x,y){ return y*GRID + x; }
function inBounds(x,y){ return x>=0 && y>=0 && x<GRID && y<GRID; }

function isSolid(t){ return t===TILE.BRICK || t===TILE.WATER; }

function tileAt(tiles, x, y){
  if (!inBounds(x,y)) return TILE.BRICK;
  return tiles[idx(x,y)];
}

/* ────────────────────────────────────────────────────────────
 * Map generation (deterministic by roomId)
 * ──────────────────────────────────────────────────────────── */
function createMap(roomId){
  const rng = makeRng(roomId);
  const tiles = new Uint8Array(GRID*GRID);
  tiles.fill(TILE.EMPTY);

  // boundary walls
  for (let x=0;x<GRID;x++){
    tiles[idx(x,0)] = TILE.BRICK;
    tiles[idx(x,GRID-1)] = TILE.BRICK;
  }
  for (let y=0;y<GRID;y++){
    tiles[idx(0,y)] = TILE.BRICK;
    tiles[idx(GRID-1,y)] = TILE.BRICK;
  }

  // central water channel (alternating)
  for (let y=4;y<GRID-4;y++){
    const x = 15 + ((y/4)|0)%2;
    tiles[idx(x,y)] = TILE.WATER;
    tiles[idx(x+1,y)] = TILE.WATER;
  }

  // brick clusters
  const clusters = [
    {x:5,y:6,w:6,h:3},
    {x:20,y:8,w:7,h:3},
    {x:7,y:18,w:5,h:4},
    {x:22,y:20,w:6,h:3},
    {x:12,y:26,w:8,h:3},
  ];
  for (const c of clusters){
    for (let yy=c.y;yy<c.y+c.h;yy++){
      for (let xx=c.x;xx<c.x+c.w;xx++){
        if ((xx+yy)%3!==0) tiles[idx(xx,yy)] = TILE.BRICK;
      }
    }
  }

  // grass areas
  const grass = [
    {x:3,y:3,w:6,h:4},
    {x:23,y:3,w:6,h:4},
    {x:3,y:24,w:6,h:4},
    {x:23,y:24,w:6,h:4},
    {x:12,y:12,w:4,h:4},
  ];
  for (const g of grass){
    for (let yy=g.y;yy<g.y+g.h;yy++){
      for (let xx=g.x;xx<g.x+g.w;xx++){
        tiles[idx(xx,yy)] = TILE.GRASS;
      }
    }
  }

  // sprinkle a bit of random bricks (keep lanes open)
  for (let i=0;i<70;i++){
    const x = 2 + ((rng()*(GRID-4))|0);
    const y = 2 + ((rng()*(GRID-4))|0);
    if (tiles[idx(x,y)]!==TILE.EMPTY) continue;
    if ((x>13 && x<19) && (y>4 && y<GRID-5)) continue; // don't block center channel
    if (rng() < 0.35) tiles[idx(x,y)] = TILE.BRICK;
  }

  // clear spawn zones
  const clearRect = (x0,y0,w,h)=>{
    for (let y=y0;y<y0+h;y++){
      for (let x=x0;x<x0+w;x++){
        if (inBounds(x,y) && tiles[idx(x,y)]!==TILE.WATER) tiles[idx(x,y)] = TILE.EMPTY;
      }
    }
  };
  clearRect(1,1,5,5);
  clearRect(GRID-6,1,5,5);
  clearRect(1,GRID-6,5,5);
  clearRect(GRID-6,GRID-6,5,5);

  return tiles;
}

/* ────────────────────────────────────────────────────────────
 * Room + simulation
 * ──────────────────────────────────────────────────────────── */
function spawnPoints(){
  // two spawns per team
  const t0 = [
    {x: 2*TILE_SIZE+8, y: (GRID-3)*TILE_SIZE+8},
    {x: (GRID-3)*TILE_SIZE+8, y: (GRID-3)*TILE_SIZE+8},
  ];
  const t1 = [
    {x: 2*TILE_SIZE+8, y: 2*TILE_SIZE+8},
    {x: (GRID-3)*TILE_SIZE+8, y: 2*TILE_SIZE+8},
  ];
  return [t0, t1];
}

function createRoom(roomId){
  const tiles = createMap(roomId);
  return {
    id: roomId,
    createdAt: nowMs(),
    lastActive: nowMs(),
    tiles,
    players: new Map(), // socketId -> player
    bullets: [],
    tileDeltas: [],
    scores: [0,0],
    ended: false,
    winnerTeam: null,
    _tick: 0
  };
}

function pickTeam(room){
  let c0=0,c1=0;
  for (const p of room.players.values()){
    if (p.team===0) c0++;
    else c1++;
  }
  return (c0<=c1) ? 0 : 1;
}

function spawnPlayer(room, player){
  const sp = spawnPoints();
  const team = player.team;
  const teamPlayers = [...room.players.values()].filter(p=>p.team===team);
  const slot = (teamPlayers.length-1) % sp[team].length;
  const pos = sp[team][slot];
  player.x = pos.x;
  player.y = pos.y;
  player.health = PLAYER_MAX_HEALTH;
  player.alive = true;
  player.respawn = 0;
  player.fireCd = 0;
}

function canMoveTo(room, x, y){
  const minX = x - TANK_HALF;
  const maxX = x + TANK_HALF;
  const minY = y - TANK_HALF;
  const maxY = y + TANK_HALF;

  const tx0 = Math.floor(minX / TILE_SIZE);
  const tx1 = Math.floor(maxX / TILE_SIZE);
  const ty0 = Math.floor(minY / TILE_SIZE);
  const ty1 = Math.floor(maxY / TILE_SIZE);

  for (let ty=ty0; ty<=ty1; ty++){
    for (let tx=tx0; tx<=tx1; tx++){
      const t = tileAt(room.tiles, tx, ty);
      if (!isSolid(t)) continue;
      const rx0 = tx*TILE_SIZE;
      const ry0 = ty*TILE_SIZE;
      const rx1 = rx0 + TILE_SIZE;
      const ry1 = ry0 + TILE_SIZE;
      if (maxX>rx0 && minX<rx1 && maxY>ry0 && minY<ry1) return false;
    }
  }
  return true;
}

function moveWithCollision(room, p, dx, dy){
  // axis separation
  const nx = clamp(p.x + dx, 14, CANVAS_SIZE-14);
  if (canMoveTo(room, nx, p.y)) p.x = nx;
  const ny = clamp(p.y + dy, 14, CANVAS_SIZE-14);
  if (canMoveTo(room, p.x, ny)) p.y = ny;
}

function stepRoom(room){
  if (room.ended) return;
  room._tick++;

  // players
  for (const p of room.players.values()){
    // respawn
    if (!p.alive){
      p.respawn -= DT;
      if (p.respawn <= 0){
        spawnPlayer(room, p);
      }
      continue;
    }

    // cooldown
    p.fireCd = Math.max(0, p.fireCd - DT);

    // input
    const inp = p.input || {};
    let mx = 0, my = 0;
    if (inp.left) mx -= 1;
    if (inp.right) mx += 1;
    if (inp.up) my -= 1;
    if (inp.down) my += 1;

    const mag = Math.hypot(mx,my) || 1;
    mx = (mx / mag) * MOVE_SPEED * DT;
    my = (my / mag) * MOVE_SPEED * DT;

    p.angle = Number.isFinite(inp.aim) ? inp.aim : p.angle;

    moveWithCollision(room, p, mx, my);

    // fire on edge OR held if server decides; we use firePressed to avoid flood
    const wantsFire = !!inp.firePressed || !!inp.fire;
    if (wantsFire && p.fireCd <= 0){
      p.fireCd = FIRE_COOLDOWN;
      const bx = p.x + Math.cos(p.angle) * 14;
      const by = p.y + Math.sin(p.angle) * 14;
      room.bullets.push({
        x: bx, y: by,
        vx: Math.cos(p.angle) * BULLET_SPEED,
        vy: Math.sin(p.angle) * BULLET_SPEED,
        team: p.team,
        owner: p.id,
        life: 2.2
      });
    }

    // clear one-shot
    if (inp.firePressed) inp.firePressed = false;
  }

  // bullets
  const bullets = room.bullets;
  for (const b of bullets){
    b.x += b.vx * DT;
    b.y += b.vy * DT;
    b.life -= DT;

    if (b.life <= 0 || b.x<0 || b.y<0 || b.x>CANVAS_SIZE || b.y>CANVAS_SIZE){
      b._dead = true;
      continue;
    }

    // tile collision
    const tx = Math.floor(b.x / TILE_SIZE);
    const ty = Math.floor(b.y / TILE_SIZE);
    const tt = tileAt(room.tiles, tx, ty);
    if (tt === TILE.BRICK){
      // destroy brick
      const i = idx(tx,ty);
      room.tiles[i] = TILE.EMPTY;
      room.tileDeltas.push({x:tx, y:ty, t:TILE.EMPTY});
      b._dead = true;
      continue;
    }
    if (tt === TILE.WATER){
      b._dead = true;
      continue;
    }

    // player hit test
    for (const p of room.players.values()){
      if (!p.alive) continue;
      if (p.team === b.team) continue;
      if (distSq(p.x,p.y,b.x,b.y) < (TANK_HALF*TANK_HALF)){
        p.health -= BULLET_DAMAGE;
        b._dead = true;

        if (p.health <= 0){
          p.alive = false;
          p.respawn = RESPAWN_TIME;

          // scoring
          room.scores[b.team] = (room.scores[b.team] || 0) + 1;

          if (room.scores[b.team] >= TARGET_SCORE){
            room.ended = true;
            room.winnerTeam = b.team;
          }
        }
        break;
      }
    }
  }
  room.bullets = bullets.filter(b=>!b._dead);
}

function distSq(ax,ay,bx,by){
  const dx=ax-bx, dy=ay-by;
  return dx*dx+dy*dy;
}

/* ────────────────────────────────────────────────────────────
 * Room manager
 * ──────────────────────────────────────────────────────────── */
const rooms = new Map(); // roomId -> room

function getOrCreateRoom(roomId){
  if (!rooms.has(roomId)){
    rooms.set(roomId, createRoom(roomId));
  }
  const r = rooms.get(roomId);
  if (r) r.lastActive = nowMs();
  return r;
}

function findQuickRoom(){
  // pick oldest non-full, non-ended room
  let best = null;
  for (const r of rooms.values()){
    if (r.ended) continue;
    if (r.players.size >= MAX_PLAYERS) continue;
    if (!best || r.createdAt < best.createdAt) best = r;
  }
  return best;
}

function cleanupRooms(){
  const t = nowMs();
  const TTL = 600000;
  for (const [id, r] of rooms.entries()){
    if (r.players.size === 0){
      // keep empty rooms for a while to support reconnect / late join
      if ((t - (r.lastActive||r.createdAt||t)) > TTL){
        rooms.delete(id);
      }
    }
  }
}

/* ────────────────────────────────────────────────────────────
 * Socket handlers
 * ──────────────────────────────────────────────────────────── */
io.on("connection", (socket)=>{
  socket.data.joined = false;

  socket.on("join", (req)=>{
    if (socket.data.joined) return;

    const mode = String(req?.mode || "quick").trim().toLowerCase();
    const name = safeName(req?.name);
    let roomId = String(req?.room || "").trim().toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,10);

    let room = null;

    if (mode === "create"){
      // generate unique
      for (let i=0;i<10;i++){
        const cand = genRoomId();
        if (!rooms.has(cand)){
          roomId = cand;
          break;
        }
      }
      room = getOrCreateRoom(roomId);
    } else if (mode === "join"){
      if (!roomId){
        socket.emit("joinError", "房间号为空。");
        return;
      }
      if (!rooms.has(roomId)){
        // Be more robust: allow creating a room when joining by id.
        // Prevents false 'room not found' due to reconnect / cleanup / cold start.
        room = getOrCreateRoom(roomId);
        socket.emit("joinInfo", "房间不存在，已为你创建新房间。请让好友加入同一房间号即可联机。");
      } else {
        room = rooms.get(roomId);
      }
    } else { // quick
      room = findQuickRoom();
      if (!room){
        roomId = genRoomId();
        room = getOrCreateRoom(roomId);
      } else {
        roomId = room.id;
      }
    }

    if (!room){
      socket.emit("joinError", "无法创建/找到房间。");
      return;
    }
    if (room.ended){
      socket.emit("joinError", "该房间比赛已结束，请创建/匹配新房间。");
      return;
    }
    if (room.players.size >= MAX_PLAYERS){
      socket.emit("joinError", "房间已满。");
      return;
    }

    const team = pickTeam(room);

    // create player
    const player = {
      id: socket.id,
      name,
      team,
      x: 0, y: 0,
      angle: 0,
      health: PLAYER_MAX_HEALTH,
      alive: true,
      respawn: 0,
      fireCd: 0,
      input: {up:false,down:false,left:false,right:false,fire:false,firePressed:false,aim:0},
      lastInputAt: 0,
      lastSeq: 0
    };
    room.players.set(socket.id, player);
    room.lastActive = nowMs();
    spawnPlayer(room, player);

    socket.join(roomId);
    socket.data.joined = true;
    socket.data.roomId = roomId;

    socket.emit("joined", { roomId, playerId: socket.id, team, targetScore: TARGET_SCORE });
    socket.emit("init", { w: GRID, h: GRID, tiles: Array.from(room.tiles) });

    // send immediate snapshot so client shows quickly
    socket.emit("snapshot", buildSnapshot(room));
  });

  socket.on("input", (inp)=>{
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const room = rooms.get(roomId);
    if (!room) return;
    room.lastActive = nowMs();
    const p = room.players.get(socket.id);
    if (!p) return;

    // rate limit: drop if too frequent
    const t = nowMs();
    if (t - p.lastInputAt < 6) return; // ~166Hz max
    p.lastInputAt = t;

    // sequence: ignore old
    const seq = (inp?.seq|0) || 0;
    if (seq && seq <= p.lastSeq) return;
    p.lastSeq = seq;

    const i = p.input;
    i.up = !!inp?.up;
    i.down = !!inp?.down;
    i.left = !!inp?.left;
    i.right = !!inp?.right;
    i.fire = !!inp?.fire;

    // firePressed is one-shot; only accept true edges
    if (inp?.firePressed) i.firePressed = true;

    const aim = Number(inp?.aim);
    if (Number.isFinite(aim)) i.aim = aim;
  });

  socket.on("disconnect", ()=>{
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const room = rooms.get(roomId);
    if (!room) return;
    room.lastActive = nowMs();

    room.players.delete(socket.id);
    room.lastActive = nowMs();
    // room cleans up in periodic sweep
  });
});

/* ────────────────────────────────────────────────────────────
 * Snapshot building + broadcasting
 * ──────────────────────────────────────────────────────────── */
function buildSnapshot(room){
  const players = [];
  for (const p of room.players.values()){
    players.push({
      id: p.id,
      name: p.name,
      team: p.team,
      x: round2(p.x),
      y: round2(p.y),
      angle: round3(p.angle),
      health: Math.max(0, p.health|0),
      alive: !!p.alive
    });
  }
  const bullets = room.bullets.map(b=>({
    x: round2(b.x),
    y: round2(b.y)
  }));
  const snap = {
    t: nowMs(),
    players,
    bullets,
    scores: room.scores,
    deltas: room.tileDeltas.splice(0, room.tileDeltas.length),
    ended: room.ended,
    winnerTeam: room.winnerTeam
  };
  return snap;
}
function round2(v){ return Math.round(v*100)/100; }
function round3(v){ return Math.round(v*1000)/1000; }

/* ────────────────────────────────────────────────────────────
 * Game loops
 * ──────────────────────────────────────────────────────────── */
setInterval(()=>{
  for (const room of rooms.values()){
    stepRoom(room);
  }
  cleanupRooms();
}, 1000/TICK_HZ);

setInterval(()=>{
  for (const room of rooms.values()){
    const snap = buildSnapshot(room);
    io.to(room.id).emit("snapshot", snap);
  }
}, 1000/SNAP_HZ);
