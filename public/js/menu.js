const $ = (id)=>document.getElementById(id);

const nameEl = $("name");
const roomEl = $("room");
const errEl = $("err");
const btnSingle = $("btnSingle");
const btnQuick = $("btnQuick");
const btnCreate = $("btnCreate");
const btnJoin = $("btnJoin");

function normRoom(s){
  return (s||"").trim().toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,10);
}
function getName(){
  const n = (nameEl.value||"").trim().slice(0,16);
  return n || "玩家";
}
function go(url){
  window.location.href = url;
}
function setErr(msg){
  errEl.textContent = msg || "";
}

(function init(){
  const saved = localStorage.getItem("tb_name");
  if (saved) nameEl.value = saved;
  roomEl.addEventListener("input", ()=> roomEl.value = normRoom(roomEl.value));
  nameEl.addEventListener("input", ()=> localStorage.setItem("tb_name", getName()));
})();

btnSingle.addEventListener("click", ()=> go("single.html"));

btnQuick.addEventListener("click", ()=>{
  setErr("");
  const name = getName();
  localStorage.setItem("tb_name", name);
  go(`multi.html?mode=quick&name=${encodeURIComponent(name)}`);
});

btnCreate.addEventListener("click", ()=>{
  setErr("");
  const name = getName();
  localStorage.setItem("tb_name", name);
  go(`multi.html?mode=create&name=${encodeURIComponent(name)}`);
});

btnJoin.addEventListener("click", ()=>{
  setErr("");
  const name = getName();
  const room = normRoom(roomEl.value);
  if (!room){
    setErr("请输入房间号后再加入。");
    return;
  }
  localStorage.setItem("tb_name", name);
  go(`multi.html?mode=join&room=${encodeURIComponent(room)}&name=${encodeURIComponent(name)}`);
});
