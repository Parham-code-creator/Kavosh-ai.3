(function(){
'use strict';
let room=null, ownerKey=null, localTracks=[], lkRoom=null, isHost=false;
const $=id=>document.getElementById(id);
function ensureUI(){
 if($('kavosh-online-overlay')) return;
 const root=document.createElement('div'); root.id='kavosh-online-overlay'; root.style.cssText='display:none;position:fixed;inset:0;z-index:10050;background:#07111f;color:#e5e7eb;overflow:auto;padding:20px;font-family:inherit';
 root.innerHTML=`
 <div style="max-width:1100px;margin:auto">
 <header style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:20px"><h2 style="font-size:22px;font-weight:800">کلاس آنلاین کاوش</h2><button id="koc-close" class="px-4 py-2 rounded-xl bg-slate-700">بازگشت به سایت</button></header>
 <section id="koc-entry" class="grid md:grid-cols-2 gap-4">
 <div class="rounded-2xl p-5 bg-slate-800"><h3 class="font-bold text-lg mb-3">ساخت کلاس جدید</h3><input id="koc-host-name" class="w-full p-3 rounded-xl bg-slate-900 mb-3" placeholder="نام شما"><button id="koc-create" class="w-full p-3 rounded-xl bg-violet-600 font-bold">ساخت کلاس و دریافت لینک</button></div>
 <div class="rounded-2xl p-5 bg-slate-800"><h3 class="font-bold text-lg mb-3">ورود به کلاس</h3><input id="koc-room" class="w-full p-3 rounded-xl bg-slate-900 mb-3" placeholder="کد کلاس یا لینک دعوت"><input id="koc-guest-name" class="w-full p-3 rounded-xl bg-slate-900 mb-3" placeholder="نام شما"><button id="koc-join" class="w-full p-3 rounded-xl bg-sky-600 font-bold">ورود به کلاس</button></div>
 </section>
 <p id="koc-status" class="my-4 text-sm text-amber-300"></p>
 <section id="koc-live" style="display:none">
 <div class="flex flex-wrap gap-2 mb-4"><button id="koc-mic" class="px-4 py-2 rounded-xl bg-slate-700">🎙 میکروفون</button><button id="koc-cam" class="px-4 py-2 rounded-xl bg-slate-700">📷 دوربین</button><button id="koc-share" class="px-4 py-2 rounded-xl bg-slate-700">🖥 اشتراک صفحه</button><button id="koc-copy" class="px-4 py-2 rounded-xl bg-slate-700">کپی لینک دعوت</button><button id="koc-end" style="display:none" class="px-4 py-2 rounded-xl bg-red-700">پایان کلاس</button><button id="koc-leave" class="px-4 py-2 rounded-xl bg-slate-700">خروج</button></div>
 <div id="koc-videos" class="grid sm:grid-cols-2 lg:grid-cols-3 gap-3"></div>
 </section></div>`;
 document.body.appendChild(root);
 $('koc-close').onclick=close;
 $('koc-create').onclick=createClass; $('koc-join').onclick=joinClass;
 $('koc-mic').onclick=toggleMic; $('koc-cam').onclick=toggleCam; $('koc-share').onclick=shareScreen;
 $('koc-copy').onclick=copyInvite; $('koc-end').onclick=endClass; $('koc-leave').onclick=leave;
}
function status(t){$('koc-status').textContent=t||''}
function open(){ensureUI();$('kavosh-online-overlay').style.display='block';const q=new URLSearchParams(location.search).get('class');if(q)$('koc-room').value=q}
function close(){if(lkRoom)leave();$('kavosh-online-overlay').style.display='none'}
async function api(path,body){const r=await fetch('/api/classes/online/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const d=await r.json();if(!r.ok)throw new Error(d.error||'خطا در ارتباط با سرور');return d}
async function connect(data,host){isHost=host;room=data.room||$('koc-room').value.trim();ownerKey=data.ownerKey||null;if(ownerKey)sessionStorage.setItem('koc-owner-'+room,ownerKey);$('koc-entry').style.display='none';$('koc-live').style.display='block';$('koc-end').style.display=host?'inline-block':'none';status('در حال اتصال به کلاس…');
 try{
  const mod=await import('https://cdn.jsdelivr.net/npm/livekit-client@2.9.6/dist/livekit-client.esm.mjs');
  lkRoom=new mod.Room({adaptiveStream:true,dynacast:true});
  lkRoom.on(mod.RoomEvent.TrackSubscribed,(track,publication,participant)=>attachTrack(track,participant.identity));
  lkRoom.on(mod.RoomEvent.TrackUnsubscribed,(track)=>{const el=track.attach();el.remove()});
  lkRoom.on(mod.RoomEvent.ParticipantDisconnected,p=>{const el=$('koc-tile-'+p.identity);if(el)el.remove()});
  await lkRoom.connect(data.serverUrl,data.token);
  const audio=await mod.createLocalAudioTrack();await lkRoom.localParticipant.publishTrack(audio);localTracks.push(audio);
  const video=await mod.createLocalVideoTrack();await lkRoom.localParticipant.publishTrack(video);localTracks.push(video);attachTrack(video,'شما');
  status('به کلاس متصل شدید. برای فعال‌کردن میکروفون و دوربین اجازه مرورگر را بدهید.');
 }catch(e){status('اتصال برقرار نشد: '+e.message);console.error(e)}
}
function attachTrack(track,id){const el=track.attach();el.style.cssText='width:100%;max-height:360px;object-fit:contain;background:#000;border-radius:14px';let tile=$('koc-tile-'+id);if(!tile){tile=document.createElement('div');tile.id='koc-tile-'+id;tile.className='rounded-2xl bg-slate-800 p-2';tile.innerHTML='<div class="text-xs mb-2"></div>';tile.querySelector('div').textContent=id;$('koc-videos').appendChild(tile)}tile.appendChild(el)}
async function createClass(){try{status('در حال ساخت کلاس…');const d=await api('create',{name:$('koc-host-name').value});$('koc-room').value=d.room;window.kocInvite=d.inviteUrl;await connect(d,true)}catch(e){status(e.message)}}
async function joinClass(){try{let v=$('koc-room').value.trim();let code=v.includes('?')?new URL(v).searchParams.get('class'):v;const d=await api('join',{room:code,name:$('koc-guest-name').value});d.room=code;window.kocInvite=location.origin+'/?class='+encodeURIComponent(code);await connect(d,false)}catch(e){status(e.message)}}
async function toggleMic(){if(!lkRoom)return;await lkRoom.localParticipant.setMicrophoneEnabled(!lkRoom.localParticipant.isMicrophoneEnabled)}
async function toggleCam(){if(!lkRoom)return;await lkRoom.localParticipant.setCameraEnabled(!lkRoom.localParticipant.isCameraEnabled)}
async function shareScreen(){if(!lkRoom)return;try{await lkRoom.localParticipant.setScreenShareEnabled(true)}catch(e){status('اشتراک صفحه پشتیبانی نشد یا اجازه داده نشد: '+e.message)}}
async function copyInvite(){const u=window.kocInvite||location.href;try{await navigator.clipboard.writeText(u);status('لینک دعوت کپی شد.')}catch(_){status(u)}}
async function endClass(){if(!isHost||!room)return;try{await api('end',{room,ownerKey:ownerKey||sessionStorage.getItem('koc-owner-'+room)});status('کلاس توسط سازنده پایان یافت.');await leave()}catch(e){status(e.message)}}
async function leave(){if(lkRoom){await lkRoom.disconnect();lkRoom=null}localTracks.forEach(t=>{try{t.stop()}catch(_){}});localTracks=[];$('koc-videos').innerHTML='';$('koc-live').style.display='none';$('koc-entry').style.display='grid';}
window.openKavoshOnlineClass=open;
})();
