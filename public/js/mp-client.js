/* Online PvP client
 * - 4 players max
 * - 2 teams
 * - server authoritative @60 tick, snapshots @20Hz
 * - client renders with interpolation + local smoothing
 */
const CANVAS_SIZE = 512;
const GRID = 32;
const TILE_SIZE = 16;

const TILE = { EMPTY:0, BRICK:1, WATER:2, GRASS:3 };

// Sight / fog-of-war: enemies outside radius are not rendered (bullets are always visible)
const VISION_RADIUS = 160;
const VISION_RADIUS_SQ = VISION_RADIUS * VISION_RADIUS;

const cv = document.getElementById("cv");
const ctx = cv.getContext("2d");
ctx.imageSmoothingEnabled = false;

// cached vignette to avoid per-frame gradients
const _vignette = document.createElement("canvas");
_vignette.width = CANVAS_SIZE; _vignette.height = CANVAS_SIZE;
{
  const vctx = _vignette.getContext("2d");
  const rg = vctx.createRadialGradient(CANVAS_SIZE/2, CANVAS_SIZE/2, 120, CANVAS_SIZE/2, CANVAS_SIZE/2, 360);
  rg.addColorStop(0, "rgba(0,0,0,0)");
  rg.addColorStop(1, "rgba(0,0,0,1)");
  vctx.fillStyle = rg;
  vctx.fillRect(0,0,CANVAS_SIZE,CANVAS_SIZE);
}


const leftHud = document.getElementById("leftHud");
const rightHud = document.getElementById("rightHud");
const msgBox = document.getElementById("msg");
const copyRoomBtn = document.getElementById("copyRoom");

function clamp(v,a,b){ return Math.max(a, Math.min(b, v)); }
function lerp(a,b,t){ return a + (b-a)*t; }
function lerpAngle(a,b,t){
  // shortest path
  let d = ((b-a+Math.PI*3)%(Math.PI*2)) - Math.PI;
  return a + d*t;
}
function dist2(ax,ay,bx,by){ const dx=ax-bx, dy=ay-by; return dx*dx+dy*dy; }

function parseQuery(){
  const p = new URLSearchParams(location.search);
  const mode = String(p.get("mode") || "quick").trim().toLowerCase();
  const room = String(p.get("room") || "").trim().toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,10);
  const name = (String(p.get("name") || "玩家").trim().slice(0,16) || "玩家");
  return { mode, room, name };
}

class Input {
  constructor(canvas){
    this._k = {up:false,down:false,left:false,right:false};
    this._fireDown = false;
    this._firePressed = false; // edge-trigger
    this.aimX = CANVAS_SIZE/2;
    this.aimY = CANVAS_SIZE/2;

    window.addEventListener("keydown", (e)=>this.onKey(e,true), {passive:false});
    window.addEventListener("keyup", (e)=>this.onKey(e,false), {passive:false});

    // Avoid stuck movement when tab loses focus
    window.addEventListener("blur", ()=>this.reset());

    canvas.addEventListener("pointermove", (e)=>this.onPointerMove(e), {passive:true});
    canvas.addEventListener("pointerdown", (e)=>this.onPointerDown(e), {passive:false});
    canvas.addEventListener("pointerup", (e)=>this.onPointerUp(e), {passive:false});
    canvas.addEventListener("contextmenu", (e)=>e.preventDefault());
  }

  // For touch controls
  setDir(dir, down){
    const v = !!down;
    if (dir==="left") this._k.left = v;
    else if (dir==="right") this._k.right = v;
    else if (dir==="up") this._k.up = v;
    else if (dir==="down") this._k.down = v;
  }
  setFireDown(down){
    if (down && !this._fireDown) this._firePressed = true;
    this._fireDown = !!down;
  }
  reset(){
    this._k = {up:false,down:false,left:false,right:false};
    this._fireDown = false;
    this._firePressed = false;
  }
  onKey(e,down){
    const k=e.code;
    if (["KeyW","KeyA","KeyS","KeyD","ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Space"].includes(k)) e.preventDefault();
    if (k==="KeyW"||k==="ArrowUp") this._k.up=down;
    if (k==="KeyS"||k==="ArrowDown") this._k.down=down;
    if (k==="KeyA"||k==="ArrowLeft") this._k.left=down;
    if (k==="KeyD"||k==="ArrowRight") this._k.right=down;
    // Space backup fire
    if (k==="Space"){
      if (down && !this._fireDown) this._firePressed=true;
      this._fireDown=down;
    }
  }
  _toCanvasXY(e){
    const r = cv.getBoundingClientRect();
    const sx = CANVAS_SIZE / r.width;
    const sy = CANVAS_SIZE / r.height;
    return {
      x: (e.clientX - r.left) * sx,
      y: (e.clientY - r.top) * sy
    };
  }
  onPointerMove(e){
    if (e.pointerType!=="mouse") return;
    const p = this._toCanvasXY(e);
    this.aimX = clamp(p.x, 0, CANVAS_SIZE);
    this.aimY = clamp(p.y, 0, CANVAS_SIZE);
  }
  onPointerDown(e){
    if (e.pointerType!=="mouse") return;
    // prevent text selection / drag behaviors on some browsers
    e.preventDefault();
    if (e.button===0){
      if (!this._fireDown) this._firePressed = true;
      this._fireDown = true;
    }
  }
  onPointerUp(e){
    if (e.pointerType!=="mouse") return;
    if (e.button===0) this._fireDown = false;
  }
  peek(){
    return { ...this._k, fire: this._fireDown, firePressed: this._firePressed, aimX:this.aimX, aimY:this.aimY };
  }
  consumeFirePressed(){
    const v = this._firePressed;
    this._firePressed = false;
    return v;
  }
}

function setupTouchControls(game){
  const bar = document.getElementById("touchBar");
  if (!bar) return;
  const isTouch = (navigator.maxTouchPoints && navigator.maxTouchPoints > 0) || ("ontouchstart" in window);
  if (!isTouch) return;

  const bindHold = (el, onDown, onUp)=>{
    if (!el) return;

    // Use Pointer Events when available; fall back to Touch Events for older webviews.
    let activePointerId = null;
    let activeTouch = false;

    const down = (e)=>{
      // Ignore desktop mouse for touch UI
      if (e && e.pointerType === "mouse") return;
      try{ e && e.preventDefault(); }catch{}
      if (activePointerId !== null || activeTouch) return;

      if (e && typeof e.pointerId === "number"){
        activePointerId = e.pointerId;
        try{ el.setPointerCapture(activePointerId); }catch{}
      }else{
        activeTouch = true;
      }
      onDown();
    };

    const up = (e)=>{
      try{ e && e.preventDefault(); }catch{}
      if (activePointerId !== null){
        if (e && typeof e.pointerId === "number" && e.pointerId !== activePointerId) return;
        activePointerId = null;
        onUp();
        return;
      }
      if (activeTouch){
        activeTouch = false;
        onUp();
      }
    };

    // Pointer events
    if (window.PointerEvent){
      el.addEventListener("pointerdown", down, {passive:false});
      el.addEventListener("pointerup", up, {passive:false});
      el.addEventListener("pointercancel", up, {passive:false});
      el.addEventListener("lostpointercapture", ()=>up(), {passive:true});
    }

    // Touch fallback
    el.addEventListener("touchstart", (e)=>down(e), {passive:false});
    el.addEventListener("touchend", (e)=>up(e), {passive:false});
    el.addEventListener("touchcancel", (e)=>up(e), {passive:false});
  };

  bindHold(document.getElementById("btnUp"),   ()=>game.input.setDir("up", true),    ()=>game.input.setDir("up", false));
  bindHold(document.getElementById("btnDown"), ()=>game.input.setDir("down", true),  ()=>game.input.setDir("down", false));
  bindHold(document.getElementById("btnLeft"), ()=>game.input.setDir("left", true),  ()=>game.input.setDir("left", false));
  bindHold(document.getElementById("btnRight"),()=>game.input.setDir("right", true), ()=>game.input.setDir("right", false));
  bindHold(document.getElementById("btnFire"), ()=>game.input.setFireDown(true),      ()=>game.input.setFireDown(false));

  const pause = document.getElementById("btnPause");
  if (pause){
    pause.addEventListener("pointerdown", (e)=>{
      if (e.pointerType === "mouse") return;
      e.preventDefault();
      game.togglePause();
    }, {passive:false});
  }
}

class TileMap {
  constructor(w,h,tiles){
    this.w=w; this.h=h;
    this.tiles = tiles; // Uint8Array
    this._bg = document.createElement("canvas");
    this._bg.width = CANVAS_SIZE; this._bg.height = CANVAS_SIZE;
    this._grass = document.createElement("canvas");
    this._grass.width = CANVAS_SIZE; this._grass.height = CANVAS_SIZE;

    this._stars = [];
    // stable "stars"
    let s = 1337;
    const rng = ()=> (s = (s*1664525 + 1013904223)>>>0)/4294967296;
    for (let i=0;i<70;i++){
      this._stars.push({x:(rng()*CANVAS_SIZE)|0, y:(rng()*CANVAS_SIZE)|0, a:0.05+rng()*0.08, p:rng()*Math.PI*2});
    }
    this.rebuildCache();
  }
  idx(x,y){ return y*this.w+x; }
  inBounds(x,y){ return x>=0&&y>=0&&x<this.w&&y<this.h; }
  get(x,y){ if(!this.inBounds(x,y)) return TILE.BRICK; return this.tiles[this.idx(x,y)]; }
  set(x,y,t){ if(!this.inBounds(x,y)) return; this.tiles[this.idx(x,y)] = t; }
  isSolid(t){ return t===TILE.BRICK || t===TILE.WATER; }

  applyDeltas(deltas){
    if (!Array.isArray(deltas) || deltas.length===0) return;
    for (const d of deltas){
      if (!d) continue;
      const x=d.x|0, y=d.y|0, t=d.t|0;
      if (this.inBounds(x,y)) this.tiles[this.idx(x,y)] = t;
    }
    this.rebuildCache();
  }

  rebuildCache(){
    // background
    const b = this._bg.getContext("2d");
    b.imageSmoothingEnabled = false;
    const g = b.createLinearGradient(0,0,0,CANVAS_SIZE);
    g.addColorStop(0, "#0f1b2c");
    g.addColorStop(1, "#0b1220");
    b.fillStyle = g;
    b.fillRect(0,0,CANVAS_SIZE,CANVAS_SIZE);

    // stars (stable positions, alpha twinkle)
    const tSec = performance.now()/1000;
    for (const s of this._stars){
      const tw = 0.5 + 0.5*Math.sin(tSec*1.2 + s.p);
      b.fillStyle = `rgba(255,255,255,${s.a*(0.65+0.35*tw)})`;
      b.fillRect(s.x, s.y, 1, 1);
    }

    // grid lines
    b.strokeStyle = "rgba(255,255,255,0.02)";
    b.lineWidth = 1;
    for (let x=0;x<=CANVAS_SIZE;x+=TILE_SIZE){
      b.beginPath(); b.moveTo(x+0.5,0); b.lineTo(x+0.5,CANVAS_SIZE); b.stroke();
    }
    for (let y=0;y<=CANVAS_SIZE;y+=TILE_SIZE){
      b.beginPath(); b.moveTo(0,y+0.5); b.lineTo(CANVAS_SIZE,y+0.5); b.stroke();
    }

    // tiles (non-grass)
    for(let y=0;y<this.h;y++){
      for(let x=0;x<this.w;x++){
        const tt = this.get(x,y);
        if (tt===TILE.EMPTY || tt===TILE.GRASS) continue;
        this.drawTile(b,x,y,tt);
      }
    }

    // grass overlay
    const gr = this._grass.getContext("2d");
    gr.clearRect(0,0,CANVAS_SIZE,CANVAS_SIZE);
    for(let y=0;y<this.h;y++){
      for(let x=0;x<this.w;x++){
        if (this.get(x,y)===TILE.GRASS) this.drawTile(gr,x,y,TILE.GRASS);
      }
    }
  }

  draw(ctx){
    ctx.drawImage(this._bg,0,0);
  }
  drawGrass(ctx){
    ctx.drawImage(this._grass,0,0);
  }

  drawTile(ctx,x,y,t){
    const px=x*TILE_SIZE, py=y*TILE_SIZE;
    if (t===TILE.BRICK){
      ctx.fillStyle = "#8c3b2f";
      ctx.fillRect(px+1,py+1,TILE_SIZE-2,TILE_SIZE-2);
      ctx.fillStyle = "rgba(255,255,255,0.08)";
      ctx.fillRect(px+2,py+2,TILE_SIZE-4,3);
      ctx.fillStyle = "rgba(0,0,0,0.25)";
      ctx.fillRect(px+2,py+TILE_SIZE-5,TILE_SIZE-4,3);
      // "brick" seams
      ctx.strokeStyle = "rgba(0,0,0,0.28)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(px+1.5, py+TILE_SIZE/2+0.5);
      ctx.lineTo(px+TILE_SIZE-1.5, py+TILE_SIZE/2+0.5);
      ctx.stroke();
    } else if (t===TILE.WATER){
      ctx.fillStyle = "#11324b";
      ctx.fillRect(px+1,py+1,TILE_SIZE-2,TILE_SIZE-2);
      ctx.fillStyle = "rgba(96,165,250,0.18)";
      for(let i=0;i<3;i++){
        ctx.fillRect(px+2+i*4, py+3+i*3, TILE_SIZE-6, 2);
      }
    } else if (t===TILE.GRASS){
      ctx.fillStyle = "rgba(34,197,94,0.16)";
      ctx.fillRect(px+1,py+1,TILE_SIZE-2,TILE_SIZE-2);
      ctx.fillStyle = "rgba(34,197,94,0.22)";
      for(let i=0;i<7;i++){
        const ox = 2 + ((i*5 + x*3 + y*7)%(TILE_SIZE-4));
        const oy = 2 + ((i*7 + x*11 + y*13)%(TILE_SIZE-4));
        ctx.fillRect(px+ox, py+oy, 2, 1);
      }
    }
  }
}

function drawTank(ctx, p, isLocal){
  const {x,y,angle,team,health,name,alive} = p;
  const col = team===0 ? "#60a5fa" : "#fb7185";
  const col2 = team===0 ? "rgba(96,165,250,0.25)" : "rgba(251,113,133,0.25)";

  if (!alive){
    ctx.globalAlpha = 0.45;
  }

  // shadow
  ctx.fillStyle = "rgba(0,0,0,0.35)";
  ctx.beginPath();
  ctx.ellipse(x, y+5, 12, 6, 0, 0, Math.PI*2);
  ctx.fill();

  ctx.save();
  ctx.translate(x,y);
  ctx.rotate(angle);

  // body
  ctx.fillStyle = col2;
  ctx.fillRect(-10,-8,20,16);
  ctx.strokeStyle = "rgba(255,255,255,0.12)";
  ctx.strokeRect(-10,-8,20,16);

  // treads
  ctx.fillStyle = "rgba(0,0,0,0.25)";
  ctx.fillRect(-12,-10,24,4);
  ctx.fillRect(-12,6,24,4);

  // turret
  ctx.fillStyle = col;
  ctx.fillRect(-6,-6,12,12);
  ctx.fillStyle = "rgba(255,255,255,0.18)";
  ctx.fillRect(-6,-6,12,3);

  // barrel
  ctx.fillStyle = col;
  ctx.fillRect(0,-2,14,4);
  ctx.fillStyle = "rgba(0,0,0,0.2)";
  ctx.fillRect(0,1,14,1);

  ctx.restore();

  // local ring
  if (isLocal){
    ctx.strokeStyle = "rgba(255,255,255,0.25)";
    ctx.beginPath();
    ctx.arc(x,y,16,0,Math.PI*2);
    ctx.stroke();
  }

  // name
  ctx.font = "12px ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Arial";
  ctx.textAlign = "center";
  ctx.textBaseline = "bottom";
  ctx.fillStyle = "rgba(255,255,255,0.9)";
  ctx.fillText(name||"", x, y-16);

  // hp bar
  const hp = clamp(health/100,0,1);
  ctx.fillStyle = "rgba(0,0,0,0.35)";
  ctx.fillRect(x-14, y-14, 28, 4);
  ctx.fillStyle = team===0 ? "rgba(96,165,250,0.85)" : "rgba(251,113,133,0.85)";
  ctx.fillRect(x-14, y-14, 28*hp, 4);

  ctx.globalAlpha = 1;
}

function drawBullet(ctx, b){
  ctx.fillStyle = "rgba(255,255,255,0.9)";
  ctx.beginPath();
  ctx.arc(b.x,b.y,2.4,0,Math.PI*2);
  ctx.fill();
}

class SnapshotBuffer {
  constructor(){
    this.buf = [];
    this.max = 20;
  }
  push(snap){
    this.buf.push(snap);
    this.buf.sort((a,b)=>a.t-b.t);
    if (this.buf.length > this.max) this.buf.splice(0, this.buf.length-this.max);
  }
  sample(t){
    const b=this.buf;
    if (b.length===0) return null;
    if (t<=b[0].t) return {a:b[0], b:b[0], u:0};
    if (t>=b[b.length-1].t) return {a:b[b.length-1], b:b[b.length-1], u:0};
    for (let i=0;i<b.length-1;i++){
      if (t>=b[i].t && t<=b[i+1].t){
        const a=b[i], c=b[i+1];
        const u = (t-a.t)/Math.max(1,(c.t-a.t));
        return {a, b:c, u};
      }
    }
    return {a:b[b.length-1], b:b[b.length-1], u:0};
  }
}

class NetClient {
  constructor(){
    this.q = parseQuery();
    this.socket = io();
    this.connected = false;

    this.roomId = "";
    this.playerId = "";
    this.team = 0;
    this.targetScore = 15;

    this.map = null;
    this.snapshots = new SnapshotBuffer();
    this.offset = 0;          // serverTime - localTime
    this.offsetS = 0;         // smoothed
    this.interpDelay = 120;   // ms
    this.lastRecv = 0;

    this.local = null;        // local predicted state
    this.predBullets = [];    // cosmetic
    this.input = new Input(cv);
    setupTouchControls(this);
    this.seq = 0;

    this._lastFrame = performance.now();

    this.paused = false;
    window.addEventListener("keydown", (e)=>{
      if (e.code==="KeyP" || e.code==="Escape"){
        e.preventDefault();
        this.togglePause();
      }
    }, {passive:false});

    this._bindSocket();
    this._loop();
    this._sendLoop();
    this._uiLoop();
  }

  _bindSocket(){
    leftHud.textContent = "连接中…";
    this.socket.on("connect", ()=>{
      this.connected = true;
      this.socket.emit("join", { mode:this.q.mode, room:this.q.room, name:this.q.name });
    });
    this.socket.on("disconnect", ()=>{
      this.connected = false;
      this._showMsg("已断开连接", "返回主页可重新进入。");
      leftHud.textContent = "已断开。";
    });
    this.socket.on("joinInfo", (m)=>{
      this._toast(String(m||""));
    });
    this.socket.on("joinError", (m)=>{
      this._showMsg("无法加入房间", String(m||"未知错误"));
    });
    this.socket.on("joined", (d)=>{
      this.roomId = d.roomId;
      this.playerId = d.playerId;
      this.team = d.team|0;
      this.targetScore = d.targetScore|0 || 15;
      copyRoomBtn.onclick = async ()=>{
        try{
          await navigator.clipboard.writeText(this.roomId);
          copyRoomBtn.textContent = "已复制";
          setTimeout(()=>copyRoomBtn.textContent="复制房间号", 900);
        }catch(_){}
      };
    });
    this.socket.on("init", (d)=>{
      const w=d.w|0, h=d.h|0;
      const tiles = new Uint8Array(d.tiles);
      this.map = new TileMap(w,h,tiles);
      leftHud.textContent = `房间 ${this.roomId || ""}（加载地图…）`;
    });
    this.socket.on("snapshot", (snap)=>{
      // clock offset
      const now = Date.now();
      const off = (snap.t|0) - now;
      // smooth
      this.offsetS = this.offsetS*0.9 + off*0.1;
      this.offset = this.offsetS;
      this.lastRecv = performance.now();

      if (this.map && snap.deltas) this.map.applyDeltas(snap.deltas);

      // store snapshot
      this.snapshots.push(snap);

      // init local predicted from server
      if (!this.local && snap.players){
        const me = snap.players.find(p=>p.id===this.playerId);
        if (me) this.local = { ...me };
      }

      // reconcile local
      if (this.local && snap.players){
        const me = snap.players.find(p=>p.id===this.playerId);
        if (me){
          const d = Math.sqrt(dist2(this.local.x,this.local.y,me.x,me.y));
          if (d>32){
            // big desync: snap
            this.local.x = me.x; this.local.y = me.y;
          } else if (d>6){
            // small desync: very gentle correction to avoid jitter
            this.local.x = lerp(this.local.x, me.x, 0.08);
            this.local.y = lerp(this.local.y, me.y, 0.08);
          }
          this.local.health = me.health;
          this.local.alive = me.alive;
        }
      }

      // end match
      if (snap.ended){
        const w = snap.winnerTeam;
        const txt = (w===0 ? "蓝队获胜" : "红队获胜");
        this._showMsg("比赛结束", `${txt}（${snap.scores?.[0]||0}:${snap.scores?.[1]||0}）`);
      }
    });
  }


  togglePause(){
    this.paused = !this.paused;
    if (this.paused){
      // Clear inputs to avoid 'stuck key' / drifting while paused
      if (typeof this.input.reset === 'function') this.input.reset();
    }
  }

  _toast(msg){
    const s = String(msg||'').trim();
    if (!s) return;
    if (this._stickyMsg) return;
    msgBox.style.display = 'block';
    msgBox.innerHTML = `<div class="muted" style="line-height:1.5">${escapeHtml(s)}</div>`;
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(()=>{
      if (!this._stickyMsg) msgBox.style.display = 'none';
    }, 1800);
  }

  _serverNow(){
    return Date.now() + this.offset;
  }

  _sendLoop(){
    // Send input at 60Hz (lightweight, state-based)
    setInterval(()=>{
      if (this.paused) return;
      if (!this.connected || !this.playerId) return;
      if (!this.local) return;

      const st = this.input.peek();
      const firePressed = this.input.consumeFirePressed();
      const aimAngle = Math.atan2(st.aimY - this.local.y, st.aimX - this.local.x);
      const payload = {
        seq: ++this.seq,
        up: !!st.up, down: !!st.down, left: !!st.left, right: !!st.right,
        fire: !!st.fire,
        firePressed: !!firePressed,
        aim: aimAngle
      };
      this.socket.emit("input", payload);

      // cosmetic immediate fire for responsiveness
      if (firePressed && this.local.alive){
        this._spawnPredBullet(this.local.x, this.local.y, aimAngle, this.local.team);
      }
    }, 1000/60);
  }

  _spawnPredBullet(x,y,ang,team){
    const spd = 255;
    const bx = x + Math.cos(ang)*14;
    const by = y + Math.sin(ang)*14;
    this.predBullets.push({x:bx,y:by,vx:Math.cos(ang)*spd,vy:Math.sin(ang)*spd,life:0.55,team});
  }

  _stepPred(dt){
    // Step local predicted a bit for responsiveness
    if (!this.local || !this.map) return;

    // update aim follows mouse; angle is visual for local
    const st = this.input.peek();
    const aimAngle = Math.atan2(st.aimY - this.local.y, st.aimX - this.local.x);
    this.local.angle = aimAngle;

    if (!this.local.alive) return;

    // movement (same as server constants)
    const speed = 92;
    let dx = 0, dy = 0;
    if (st.left) dx -= 1;
    if (st.right) dx += 1;
    if (st.up) dy -= 1;
    if (st.down) dy += 1;
    const mag = Math.hypot(dx,dy) || 1;
    dx = (dx/mag)*speed*dt;
    dy = (dy/mag)*speed*dt;

    // apply with collision
    this._moveWithCollision(this.local, dx, dy);
  }

  _moveWithCollision(p, dx, dy){
    // AABB collision with tiles
    const half = 10;
    const tryMove = (nx, ny)=>{
      const minX = nx-half, maxX = nx+half;
      const minY = ny-half, maxY = ny+half;

      const tx0 = Math.floor(minX / TILE_SIZE);
      const tx1 = Math.floor(maxX / TILE_SIZE);
      const ty0 = Math.floor(minY / TILE_SIZE);
      const ty1 = Math.floor(maxY / TILE_SIZE);

      for (let ty=ty0; ty<=ty1; ty++){
        for (let tx=tx0; tx<=tx1; tx++){
          const t = this.map.get(tx,ty);
          if (!this.map.isSolid(t)) continue;
          const rx0 = tx*TILE_SIZE;
          const ry0 = ty*TILE_SIZE;
          const rx1 = rx0 + TILE_SIZE;
          const ry1 = ry0 + TILE_SIZE;
          if (maxX>rx0 && minX<rx1 && maxY>ry0 && minY<ry1){
            return false;
          }
        }
      }
      return true;
    };

    // axis separation (match server)
    const nx = clamp(p.x + dx, 14, CANVAS_SIZE-14);
    if (tryMove(nx, p.y)) p.x = nx;
    const ny = clamp(p.y + dy, 14, CANVAS_SIZE-14);
    if (tryMove(p.x, ny)) p.y = ny;
  }

  _stepPredBullets(dt){
    if (!this.map) return;
    for (const b of this.predBullets){
      b.x += b.vx*dt;
      b.y += b.vy*dt;
      b.life -= dt;
      if (b.life<=0) b._dead = true;
      // simple wall collision
      const tx = (b.x / TILE_SIZE)|0;
      const ty = (b.y / TILE_SIZE)|0;
      if (this.map.isSolid(this.map.get(tx,ty))) b._dead = true;
    }
    this.predBullets = this.predBullets.filter(b=>!b._dead);
  }

  _loop(){
    requestAnimationFrame(()=>this._loop());

    const now = performance.now();
    const dt = clamp((now - this._lastFrame)/1000, 0, 1/15);
    this._lastFrame = now;
    if (!this.paused){
      if (this.map) this._stepPred(dt);
      this._stepPredBullets(dt);
    }

    this._render();
  }

  _render(){
    ctx.clearRect(0,0,CANVAS_SIZE,CANVAS_SIZE);
    if (!this.map){
      ctx.fillStyle = "rgba(0,0,0,0.3)";
      ctx.fillRect(0,0,CANVAS_SIZE,CANVAS_SIZE);
      ctx.fillStyle = "rgba(255,255,255,0.8)";
      ctx.font = "14px ui-sans-serif, system-ui, -apple-system, Arial";
      ctx.textAlign = "center";
      ctx.fillText("加载中…", CANVAS_SIZE/2, CANVAS_SIZE/2);
      return;
    }

    this.map.draw(ctx);

    // sample snapshots for remote entities
    const t = this._serverNow() - this.interpDelay;
    const s = this.snapshots.sample(t);

    let players = [];
    let bullets = [];

    if (s && s.a && s.b){
      // players
      const mapA = new Map((s.a.players||[]).map(p=>[p.id,p]));
      const mapB = new Map((s.b.players||[]).map(p=>[p.id,p]));
      const ids = new Set([...mapA.keys(), ...mapB.keys()]);
      for (const id of ids){
        const pa = mapA.get(id) || mapB.get(id);
        const pb = mapB.get(id) || mapA.get(id);
        const u = s.u;
        if (!pa || !pb) continue;

        players.push({
          id,
          name: pa.name || pb.name || "",
          team: pa.team|0,
          alive: !!(u<0.5 ? pa.alive : pb.alive),
          health: lerp(pa.health||0, pb.health||0, u),
          x: lerp(pa.x||0, pb.x||0, u),
          y: lerp(pa.y||0, pb.y||0, u),
          angle: lerpAngle(pa.angle||0, pb.angle||0, u)
        });
      }

      // bullets: no interpolation, use latest
      bullets = (s.b.bullets || s.a.bullets || []);
    }

    // Local center for vision checks
    const lc = this.local ? {x:this.local.x, y:this.local.y} : (players.find(p=>p.id===this.playerId) || null);
    const lcx = lc ? lc.x : CANVAS_SIZE/2;
    const lcy = lc ? lc.y : CANVAS_SIZE/2;

    // draw remote players first (only if within vision radius)
    for (const p of players){
      if (p.id===this.playerId) continue;
      if (!p.alive) continue;
      if (dist2(p.x,p.y,lcx,lcy) > VISION_RADIUS_SQ) continue;
      drawTank(ctx,p,false);
    }

    // draw predicted local
    if (this.local){
      drawTank(ctx,this.local,true);
    }

    // bullets (always visible, even outside vision)
    for (const b of bullets) drawBullet(ctx,b);
    for (const b of this.predBullets) drawBullet(ctx,b);

    // Vision circle overlay
    ctx.save();
    ctx.globalAlpha = 0.6;
    ctx.strokeStyle = "rgba(255,255,255,0.16)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(lcx, lcy, VISION_RADIUS, 0, Math.PI*2);
    ctx.stroke();
    ctx.restore();

    // grass overlay
    this.map.drawGrass(ctx);

    // subtle vignette
    ctx.globalAlpha = 0.25;
    ctx.drawImage(_vignette,0,0);
    ctx.globalAlpha = 1;

    if (this.paused){
      ctx.fillStyle = "rgba(0,0,0,0.45)";
      ctx.fillRect(0,0,CANVAS_SIZE,CANVAS_SIZE);
      ctx.fillStyle = "rgba(255,255,255,0.92)";
      ctx.font = "900 22px ui-sans-serif, system-ui, -apple-system, Arial";
      ctx.textAlign = "center";
      ctx.fillText("已暂停", CANVAS_SIZE/2, CANVAS_SIZE/2 - 6);
      ctx.font = "14px ui-sans-serif, system-ui, -apple-system, Arial";
      ctx.fillStyle = "rgba(255,255,255,0.78)";
      ctx.fillText("按 P / Esc 继续", CANVAS_SIZE/2, CANVAS_SIZE/2 + 18);
    }
  }

  _uiLoop(){
    setInterval(()=>{
      const last = this.snapshots.buf[this.snapshots.buf.length-1];
      const ping = this.lastRecv ? Math.max(0, (performance.now()-this.lastRecv)|0) : 0;

      if (!this.connected){
        leftHud.textContent = "未连接";
        rightHud.textContent = "";
        return;
      }

      if (!last){
        leftHud.textContent = `房间 ${this.roomId||""}（等待服务器…）`;
        rightHud.textContent = "";
        return;
      }

      const scores = last.scores || [0,0];
      const list = (last.players||[]).slice().sort((a,b)=> (a.team-b.team) || (a.name||"").localeCompare(b.name||""));

      const me = list.find(p=>p.id===this.playerId);
      const teamName = (this.team===0 ? "蓝队" : "红队");
      leftHud.innerHTML = `
        <div><b>房间：</b>${this.roomId||"-"}</div>
        <div><b>我的阵营：</b>${teamName}</div>
        <div><b>我的生命：</b>${me ? Math.max(0, me.health|0) : '-'}</div>
        <div><b>比分：</b>蓝 ${scores[0]||0} : 红 ${scores[1]||0}（先到 ${this.targetScore}）</div>
        <div><b>延迟：</b>${ping} ms</div>
        <div style="margin-top:8px"><span class="muted">玩家列表</span></div>
        ${list.map(p=>{
          const tn = p.team===0 ? "蓝" : "红";
          const mark = p.id===this.playerId ? "（你）" : "";
          const alive = p.alive ? "" : "（阵亡）";
          return `<div>${tn} - ${escapeHtml(p.name||"玩家")}${mark}${alive}</div>`;
        }).join("")}
      `;

      rightHud.innerHTML = `
        <div><b>操作：</b>方向键/WASD 移动 · 鼠标左键开火 · P 暂停</div>
        <div class="muted" style="margin-top:8px">
          提示：如发现卡顿，通常是浏览器后台限帧或机器性能过低；游戏逻辑在服务器固定 tick 运行，客户端仅插值渲染。
        </div>
      `;
    }, 250);
  }

  _showMsg(title, body){
    this._stickyMsg = true;
    msgBox.style.display = "block";
    msgBox.innerHTML = `<div style="font-weight:800;font-size:16px;margin-bottom:6px">${escapeHtml(title)}</div>
    <div class="muted" style="line-height:1.5">${escapeHtml(body)}</div>`;
  }
}

function escapeHtml(s){
  return String(s||"").replace(/[&<>"']/g, (c)=>({
    "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"
  }[c]));
}

new NetClient();
