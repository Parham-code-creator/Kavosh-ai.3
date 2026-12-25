(function () {
'use strict';
let roomName = '', ownerKey = null, lkRoom = null, localTracks = [], isHost = false, inviteUrl = '', handRaised = false;
const raisedHands = new Map();
const attendance = new Map();
let attendanceStartedAt = 0, boardDrawing = false, boardLastPoint = null, boardLastSentAt = 0, classRecorder = null, recordingChunks = [];
const $ = id => document.getElementById(id);
const esc = s => String(s || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function ensureUI() {
  if ($('kavosh-online-overlay')) return;
  const root = document.createElement('div');
  root.id = 'kavosh-online-overlay';
  root.innerHTML = `
  <style>
  #kavosh-online-overlay{position:fixed;inset:0;z-index:10050;display:none;overflow:auto;color:#eef2ff;background:radial-gradient(ellipse at 15% 0%,rgba(99,102,241,.24),transparent 38%),radial-gradient(ellipse at 90% 15%,rgba(14,165,233,.17),transparent 32%),#080d1b;font-family:inherit;padding:clamp(14px,3vw,34px);direction:rtl}
  #kavosh-online-overlay *{box-sizing:border-box}#kavosh-online-overlay .koc-wrap{max-width:1180px;margin:auto}
  #kavosh-online-overlay .koc-top{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-bottom:28px}
  #kavosh-online-overlay .koc-brand{display:flex;align-items:center;gap:13px}.koc-logo{width:48px;height:48px;border-radius:16px;display:grid;place-items:center;background:linear-gradient(135deg,#8b5cf6,#2563eb);box-shadow:0 12px 34px #4f46e555;font-size:21px}
  #kavosh-online-overlay h1{font-size:clamp(21px,3vw,30px);font-weight:900;margin:0;letter-spacing:-.5px}#kavosh-online-overlay .koc-sub{color:#9aa8c5;font-size:13px;margin-top:4px}
  #kavosh-online-overlay button{cursor:pointer;border:1px solid #ffffff18;transition:.2s;font:inherit}#kavosh-online-overlay button:hover{transform:translateY(-1px);filter:brightness(1.12)}#kavosh-online-overlay button:disabled{opacity:.55;cursor:wait;transform:none}
  #kavosh-online-overlay .koc-quiet{background:#ffffff0b;color:#dbe5ff;border-radius:13px;padding:11px 15px}
  #kavosh-online-overlay .koc-hero{padding:clamp(22px,4vw,38px);border:1px solid #a5b4fc24;border-radius:26px;background:linear-gradient(120deg,#171c37e8,#101a2de8);box-shadow:0 24px 70px #0005;margin-bottom:20px}
  #kavosh-online-overlay .koc-pill{display:inline-flex;align-items:center;gap:8px;color:#c4b5fd;background:#8b5cf622;border:1px solid #a78bfa38;border-radius:99px;padding:7px 12px;font-size:12px;font-weight:800}
  #kavosh-online-overlay .koc-hero h2{font-size:clamp(23px,4vw,36px);line-height:1.5;margin:13px 0 7px;font-weight:900}#kavosh-online-overlay .koc-hero p{color:#aab7d0;margin:0;line-height:2;font-size:14px;max-width:700px}
  #kavosh-online-overlay .koc-cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}
  #kavosh-online-overlay .koc-card{background:linear-gradient(145deg,#17223a,#111a2c);border:1px solid #a5b4fc20;border-radius:23px;padding:clamp(18px,3vw,26px);box-shadow:0 18px 50px #0003}
  #kavosh-online-overlay .koc-card-icon{width:44px;height:44px;display:grid;place-items:center;border-radius:14px;margin-bottom:16px;font-size:19px;background:#8b5cf626;color:#c4b5fd}
  #kavosh-online-overlay .koc-card h3{font-size:19px;font-weight:900;margin:0 0 7px}#kavosh-online-overlay .koc-card p{color:#98a8c4;font-size:13px;line-height:1.9;margin:0 0 19px}
  #kavosh-online-overlay .koc-field{width:100%;background:#080f20;border:1px solid #33415d;color:#f1f5ff;border-radius:13px;padding:14px 15px;margin-bottom:11px;outline:none;min-height:48px}
  #kavosh-online-overlay .koc-field:focus{border-color:#8b5cf6;box-shadow:0 0 0 3px #8b5cf626}#kavosh-online-overlay .koc-field::placeholder{color:#71809e}
  #kavosh-online-overlay .koc-primary{width:100%;border:0!important;border-radius:14px;padding:14px 16px;color:white;font-weight:900;background:linear-gradient(100deg,#7c3aed,#4f46e5);box-shadow:0 9px 24px #6d28d944}
  #kavosh-online-overlay .koc-secondary{width:100%;border:0!important;border-radius:14px;padding:14px 16px;color:white;font-weight:900;background:linear-gradient(100deg,#0284c7,#2563eb);box-shadow:0 9px 24px #0284c744}
  #kavosh-online-overlay .koc-status{margin:18px 0;padding:13px 16px;border:1px solid #fbbf2433;background:#f59e0b0d;color:#fcd78b;border-radius:14px;font-size:13px;line-height:1.9;display:none;overflow-wrap:anywhere}
  #kavosh-online-overlay .koc-status.show{display:block}#kavosh-online-overlay .koc-status.good{border-color:#34d39944;background:#10b98112;color:#a7f3d0}#kavosh-online-overlay .koc-status.bad{border-color:#fb718544;background:#ef444412;color:#fecaca}
  #kavosh-online-overlay .koc-livehead{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin:20px 0}
  #kavosh-online-overlay .koc-roomlabel{color:#c7d2fe;font-size:13px;overflow-wrap:anywhere}#kavosh-online-overlay .koc-controls{display:flex;gap:9px;flex-wrap:wrap;margin-bottom:17px}
  #kavosh-online-overlay .koc-control{background:#1b2942;color:#e5edff;padding:11px 15px;border-radius:13px;font-size:13px;font-weight:800}
  #kavosh-online-overlay .koc-control.active{background:#312e81;border-color:#818cf8;color:#ddd6fe}#kavosh-online-overlay .koc-control.hand-raised{background:#92400e;border-color:#fbbf24;color:#fef3c7}#kavosh-online-overlay .koc-hands{display:none;margin:0 0 16px;padding:14px 16px;border:1px solid #fbbf2455;background:#f59e0b12;border-radius:15px;color:#fde68a;font-size:13px;line-height:1.9}#kavosh-online-overlay .koc-hands.show{display:block}#kavosh-online-overlay .koc-hands strong{display:block;margin-bottom:5px;color:#fef3c7}#kavosh-online-overlay .koc-control.danger{background:#7f1d1d;color:#fee2e2}
  #kavosh-online-overlay .koc-host-panel{display:none;margin:0 0 18px;padding:18px;border:1px solid #a5b4fc24;border-radius:18px;background:#111b30}#kavosh-online-overlay .koc-host-panel.show{display:block}#kavosh-online-overlay .koc-host-panel h3{margin:0 0 12px;font-size:17px}#kavosh-online-overlay .koc-participant{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 0;border-top:1px solid #ffffff14}#kavosh-online-overlay .koc-participant-name{font-weight:800;font-size:13px}#kavosh-online-overlay .koc-perms{display:flex;gap:7px;flex-wrap:wrap}#kavosh-online-overlay .koc-perms button{padding:7px 10px;border-radius:10px;background:#26344d;color:#dbeafe;font-size:11px}#kavosh-online-overlay .koc-perms button.off{background:#713f12;color:#fef3c7}#kavosh-online-overlay .koc-perms button.kick{background:#7f1d1d;color:#fee2e2}
    #kavosh-online-overlay .koc-videos{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:14px}
  #kavosh-online-overlay .koc-tile{min-height:190px;background:linear-gradient(145deg,#18243a,#0d1424);border:1px solid #ffffff18;border-radius:19px;padding:10px;overflow:hidden}
  #kavosh-online-overlay .koc-tile video{width:100%;height:100%;max-height:430px;min-height:170px;object-fit:cover;background:#050914;border-radius:12px}
  #kavosh-online-overlay .koc-tile audio{display:none}#kavosh-online-overlay .koc-tile-name{font-size:12px;color:#cbd5e1;padding:5px 4px 9px}
  #kavosh-online-overlay .koc-footer{color:#71809e;font-size:11px;text-align:center;margin:24px 0 5px}
  @media(max-width:680px){#kavosh-online-overlay .koc-cards{grid-template-columns:1fr}#kavosh-online-overlay .koc-top{align-items:flex-start}#kavosh-online-overlay .koc-control{flex:1 1 42%;}}
  
  #kavosh-online-overlay .koc-class-layout{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:16px;align-items:stretch;padding-bottom:12px}
  #kavosh-online-overlay .koc-main-stage{min-width:0}
  #kavosh-online-overlay .koc-board{background:#fff;border-radius:16px;overflow:hidden;margin:0 0 14px;box-shadow:0 12px 32px #0005}
  #kavosh-online-overlay .koc-board-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;background:#17233a;color:#e5edff;font-size:13px;font-weight:800}
  #kavosh-online-overlay .koc-board-tools{display:flex;gap:6px;flex-wrap:wrap}
  #kavosh-online-overlay .koc-board-tools button{border-radius:9px;padding:7px 10px;background:#293957;color:#fff;font-size:12px}
  #kavosh-online-overlay #koc-board-canvas{display:block;width:100%;height:360px;touch-action:none;cursor:crosshair;background:#fff}
  #kavosh-online-overlay .koc-attendance{padding:10px;border-top:1px solid #ffffff18}
  #kavosh-online-overlay .koc-attendance button{padding:8px 10px;border-radius:9px;background:#26344d;color:#e5edff;font-size:12px;margin:4px 0}
  #kavosh-online-overlay .koc-attendance-list{font-size:11px;color:#cbd5e1;line-height:1.9;max-height:150px;overflow:auto}
  #kavosh-online-overlay .koc-sidebar{display:flex;flex-direction:column;gap:10px;min-height:520px;max-height:calc(100vh - 180px);overflow:auto;background:#111b30;border:1px solid #a5b4fc24;border-radius:18px;padding:10px}
  #kavosh-online-overlay .koc-side-title{font-size:13px;font-weight:900;color:#c4b5fd;padding:5px 10px 8px;margin:0;border-bottom:1px solid #ffffff18}#kavosh-online-overlay .koc-side-users{display:flex;flex-direction:column;min-height:0;height:42%;border-bottom:1px solid #ffffff20}#kavosh-online-overlay .koc-side-users .koc-users-list{flex:1;min-height:0}
  #kavosh-online-overlay .koc-users-list{overflow:auto;padding:10px;flex:1}
  #kavosh-online-overlay .koc-user-row{padding:10px;border-bottom:1px solid #ffffff12;font-size:13px;display:flex;gap:8px;align-items:center}
  #kavosh-online-overlay .koc-user-dot{width:8px;height:8px;border-radius:50%;background:#34d399;flex:none}
  #kavosh-online-overlay .koc-chat-panel{display:flex;flex-direction:column;min-height:0;height:58%;flex:1}
  #kavosh-online-overlay .koc-chat-messages{padding:12px;overflow:auto;flex:1;display:flex;flex-direction:column;gap:9px}
  #kavosh-online-overlay .koc-chat-msg{padding:9px 11px;background:#1b2942;border-radius:12px;overflow-wrap:anywhere;font-size:12px;line-height:1.8}
  #kavosh-online-overlay .koc-chat-msg b{display:block;color:#c4b5fd;margin-bottom:3px}
  #kavosh-online-overlay .koc-chat-form{display:flex;gap:7px;padding:10px;border-top:1px solid #ffffff18}
  #kavosh-online-overlay .koc-chat-form input{min-width:0;flex:1;background:#080f20;border:1px solid #33415d;color:#fff;border-radius:10px;padding:10px}
  #kavosh-online-overlay .koc-chat-form button{background:#4f46e5;color:white;border-radius:10px;padding:0 13px}
  #kavosh-online-overlay .koc-bottom-bar{position:static;z-index:5;transform:none;display:flex;align-items:center;justify-content:center;gap:7px;padding:9px;background:#111b30ed;border:1px solid #a5b4fc38;border-radius:16px;box-shadow:0 12px 35px #0006;max-width:100%;flex-wrap:wrap}
  #kavosh-online-overlay .koc-icon-btn{width:46px;height:46px;border-radius:15px;background:#26344d;color:#e5edff;font-size:20px;display:grid;place-items:center}
  #kavosh-online-overlay .koc-icon-btn.active{background:#3730a3;border-color:#818cf8}
  #kavosh-online-overlay .koc-icon-btn.hand-raised{background:#92400e;border-color:#fbbf24}
  #kavosh-online-overlay .koc-icon-btn.danger{background:#7f1d1d;color:#fee2e2}
  #kavosh-online-overlay .koc-host-panel{margin-top:0;order:0}#kavosh-online-overlay .koc-side-users{order:1;flex:0 0 170px;height:auto}#kavosh-online-overlay .koc-chat-panel{order:2;flex:1 0 230px;height:auto}#kavosh-online-overlay .koc-icon-btn{flex:1 1 40px;min-width:40px}#kavosh-online-overlay .koc-stage-asset{display:none;margin:0 auto 16px;max-width:100%;padding:12px;border:1px solid #818cf855;border-radius:18px;background:#111b30;text-align:center}#kavosh-online-overlay .koc-stage-asset.show{display:block}#kavosh-online-overlay .koc-stage-asset img,#kavosh-online-overlay .koc-stage-asset video{max-width:100%;max-height:65vh;border-radius:12px}#kavosh-online-overlay .koc-stage-asset iframe{max-width:100%;border-radius:12px}#kavosh-online-overlay .koc-asset-tools{display:flex;justify-content:center;gap:8px;flex-wrap:wrap;margin-top:8px}#kavosh-online-overlay .koc-asset-tools button,#kavosh-online-overlay .koc-asset-tools a{padding:8px 12px;border-radius:10px;background:#26344d;color:#fff;text-decoration:none}
  @media(max-width:760px){#kavosh-online-overlay .koc-class-layout{grid-template-columns:1fr;gap:12px}#kavosh-online-overlay .koc-sidebar{max-height:none;min-height:0;grid-row:2}#kavosh-online-overlay .koc-bottom-bar{gap:6px;padding:7px}#kavosh-online-overlay .koc-icon-btn{width:42px;height:42px;border-radius:13px}}

  </style>
  <div class="koc-wrap">
   <header class="koc-top"><div class="koc-brand"><div class="koc-logo">✦</div><div><h1>کلاس آنلاین کاوش</h1><div class="koc-sub">فضای زنده برای یادگیری و همکاری</div></div></div><button id="koc-close" class="koc-quiet">← بازگشت به سایت</button></header>
   <section id="koc-entry">
    <div class="koc-hero"><span class="koc-pill">● اتاق گفت‌وگوی زنده</span><h2>یادگیری، نزدیک‌تر از همیشه</h2><p>کلاس خودت را بساز، لینک دعوت را بفرست و با صدا، تصویر و اشتراک‌گذاری صفحه با دیگران همراه شو.</p></div>
    <div class="koc-cards">
     <article class="koc-card"><div class="koc-card-icon">✧</div><h3>میزبان کلاس شو</h3><p>یک اتاق اختصاصی بساز و لینک ورود را با شرکت‌کننده‌ها به اشتراک بگذار.</p><input id="koc-host-name" class="koc-field" maxlength="80" placeholder="نام میزبان (اختیاری)"><button id="koc-create" class="koc-primary">＋ ساخت کلاس جدید</button></article>
     <article class="koc-card"><div class="koc-card-icon" style="background:#0ea5e926;color:#7dd3fc">↗</div><h3>ورود به کلاس</h3><p>کد کلاس یا لینک دعوتی را که میزبان فرستاده وارد کن.</p><input id="koc-room" class="koc-field" placeholder="کد کلاس یا لینک دعوت"><input id="koc-guest-name" class="koc-field" maxlength="80" placeholder="نام شما"><button id="koc-join" class="koc-secondary">ورود به کلاس ←</button></article>
    </div>
   </section>
   <div id="koc-status" class="koc-status" role="status" aria-live="polite"></div>
   <section id="koc-live" style="display:none"><div class="koc-livehead"><div><div style="font-weight:900;font-size:20px">اتاق کلاس</div><div id="koc-roomlabel" class="koc-roomlabel"></div></div><span class="koc-pill">● پخش زنده</span></div>
    <div class="koc-class-layout"><div class="koc-main-stage"><section class="koc-board"><div class="koc-board-head"><span>تخته هوشمند کلاس</span><div class="koc-board-tools"><button id="koc-board-pen" type="button">قلم</button><button id="koc-board-eraser" type="button">پاک‌کن</button><button id="koc-board-clear" type="button">پاک‌کردن تخته</button></div></div><canvas id="koc-board-canvas" aria-label="تخته تعاملی کلاس"></canvas></section><div id="koc-stage-asset" class="koc-stage-asset"></div><div id="koc-hands" class="koc-hands" role="status" aria-live="polite"></div><div id="koc-videos" class="koc-videos"></div></div><aside class="koc-sidebar"><section id="koc-host-panel" class="koc-host-panel"><h3>مدیریت کلاس و دسترسی‌ها</h3><div id="koc-participants">در حال دریافت فهرست…</div><div id="koc-host-upload" style="display:none"><input id="koc-file-input" class="koc-field" type="file" accept="image/*,video/*,.pdf,.ppt,.pptx,.doc,.docx,.txt"><button id="koc-upload-btn" class="koc-primary" type="button">ارسال فایل به صحنه کلاس</button></div></section><section id="koc-users-panel" class="koc-side-users"><h3 class="koc-side-title">کاربران حاضر</h3><div id="koc-users-list" class="koc-users-list">در حال دریافت کاربران…</div><div class="koc-attendance"><strong>حضور و غیاب</strong><div id="koc-attendance-summary" class="koc-attendance-list">هنوز داده‌ای ثبت نشده است.</div><button id="koc-attendance-export" type="button" style="display:none">دریافت گزارش حضور (CSV)</button></div></section><section id="koc-chat-panel" class="koc-chat-panel"><h3 class="koc-side-title">گفت‌وگوی کلاس</h3><div id="koc-chat-messages" class="koc-chat-messages" aria-live="polite"></div><form id="koc-chat-form" class="koc-chat-form"><input id="koc-chat-input" maxlength="1000" autocomplete="off" placeholder="پیامت را بنویس…"><button type="submit" aria-label="ارسال پیام">➤</button></form></section><div class="koc-bottom-bar"><button id="koc-mic" class="koc-icon-btn" title="روشن/خاموش‌کردن میکروفون" aria-label="روشن/خاموش‌کردن میکروفون">🎙️</button><button id="koc-cam" class="koc-icon-btn" title="روشن/خاموش‌کردن دوربین" aria-label="روشن/خاموش‌کردن دوربین">📷</button><button id="koc-share" class="koc-icon-btn" title="اشتراک صفحه" aria-label="اشتراک صفحه">🖥️</button><button id="koc-hand" class="koc-icon-btn" title="بالا بردن دست" aria-label="بالا بردن دست" aria-pressed="false">✋</button><button id="koc-copy" class="koc-icon-btn" title="کپی دعوت" aria-label="کپی دعوت">🔗</button><button id="koc-record" class="koc-icon-btn" title="ضبط رسانه‌های این دستگاه" aria-label="ضبط رسانه‌های این دستگاه">⏺️</button><button id="koc-end" class="koc-icon-btn danger" title="پایان کلاس" aria-label="پایان کلاس" style="display:none">⏹️</button><button id="koc-leave" class="koc-icon-btn" title="خروج" aria-label="خروج">🚪</button></div></aside></div>
   </section>
   <div class="koc-footer">Kavosh AI · کلاس آنلاین</div>
  </div>`;
  document.body.appendChild(root);
  $('koc-close').onclick=close; $('koc-create').onclick=createClass; $('koc-join').onclick=joinClass;
  $('koc-mic').onclick=toggleMic; $('koc-cam').onclick=toggleCam; $('koc-share').onclick=shareScreen; $('koc-hand').onclick=toggleRaiseHand;
  $('koc-copy').onclick=copyInvite; $('koc-end').onclick=endClass; $('koc-leave').onclick=leave;
  $('koc-chat-form').onsubmit=sendChatMessage;
  $('koc-board-pen').onclick=()=>setBoardTool('pen');$('koc-board-eraser').onclick=()=>setBoardTool('eraser');$('koc-board-clear').onclick=clearBoard;
  $('koc-attendance-export').onclick=exportAttendance;$('koc-record').onclick=toggleClassRecording;initBoard();
}
function status(message,kind='') { const el=$('koc-status'); if(!el)return; el.textContent=message||'';el.className='koc-status'+(message?' show ':'')+(kind?' '+kind:''); }
function open(){ensureUI();$('kavosh-online-overlay').style.display='block';const q=new URLSearchParams(location.search).get('class');if(q)$('koc-room').value=q;checkStatus();}
function close(){if(lkRoom)leave();$('kavosh-online-overlay').style.display='none';}
async function api(path,body,method='POST'){
 const opts={method,headers:{'Accept':'application/json'}};
 if(method!=='GET'){opts.headers['Content-Type']='application/json';opts.body=JSON.stringify(body||{});}
 let response;
 try{response=await fetch('/api/classes/online/'+path,opts);}catch(e){throw new Error('ارتباط با سرور کاوش برقرار نشد. اینترنت یا وضعیت سرویس Render را بررسی کن.');}
 const raw=await response.text();let data={};try{data=raw?JSON.parse(raw):{};}catch(_){}
 if(!response.ok)throw new Error(data.error||('خطای سرور ('+response.status+'). ممکن است نسخه جدید هنوز روی Render منتشر نشده باشد.'));
 return data;
}
async function checkStatus(){try{const d=await api('status',null,'GET');if(!d.configured)status('تنظیمات LiveKit روی سرور کامل نیست. متغیرهای LIVEKIT_URL، LIVEKIT_API_KEY و LIVEKIT_API_SECRET را در Render بررسی کن.','bad');else status('سرویس کلاس آنلاین آماده است. می‌توانی کلاس بسازی یا وارد شوی.','good');}catch(e){status(e.message,'bad');}}
function roomFromInput(value){const v=String(value||'').trim();if(!v)return '';try{if(/^https?:\/\//i.test(v)){const u=new URL(v);return u.searchParams.get('class')||u.searchParams.get('room')||'';}}catch(_){}return v;}
async function loadLiveKit(){try{return await import('https://cdn.jsdelivr.net/npm/livekit-client@2.9.6/dist/livekit-client.esm.mjs');}catch(e){throw new Error('بارگذاری کتابخانه تماس ناموفق بود. اتصال اینترنت یا دسترسی به CDN را بررسی کن.');}}
async function connect(data,host){
 isHost=host;roomName=data.room||roomFromInput($('koc-room').value);ownerKey=data.ownerKey||null;inviteUrl=data.inviteUrl||inviteUrl||location.origin+'/?class='+encodeURIComponent(roomName);
 if(ownerKey)sessionStorage.setItem('koc-owner-'+roomName,ownerKey);
 $('koc-entry').style.display='none';$('koc-live').style.display='block';requestAnimationFrame(()=>{if(window.kocResizeBoard)window.kocResizeBoard();});$('koc-end').style.display=host?'inline-flex':'none';$('koc-host-panel').classList.toggle('show',host);$('koc-host-upload').style.display=host?'block':'none';$('koc-roomlabel').textContent='کد کلاس: '+roomName;status('در حال اتصال به اتاق…');
 try{
  const mod=await loadLiveKit();lkRoom=new mod.Room({adaptiveStream:true,dynacast:true});
  lkRoom.on(mod.RoomEvent.TrackSubscribed,(track,publication,participant)=>attachTrack(track,participant.identity,participant.name));
  lkRoom.on(mod.RoomEvent.TrackUnsubscribed,(track)=>detachTrack(track));
  lkRoom.on(mod.RoomEvent.ParticipantDisconnected,p=>{markAttendance(p,true);removeTile(p.identity);raisedHands.delete(p.identity);renderRaisedHands();renderAttendance();});
  lkRoom.on(mod.RoomEvent.DataReceived,(payload,participant)=>handleRoomData(payload,participant));
  lkRoom.on(mod.RoomEvent.ParticipantConnected,p=>{markAttendance(p);renderUsers();});
  lkRoom.on(mod.RoomEvent.TrackMuted,()=>renderUsers());
  lkRoom.on(mod.RoomEvent.TrackUnmuted,()=>renderUsers());
  lkRoom.on(mod.RoomEvent.LocalTrackPublished,()=>renderUsers());
  lkRoom.on(mod.RoomEvent.LocalTrackUnpublished,()=>renderUsers());
  lkRoom.on(mod.RoomEvent.ParticipantDisconnected,()=>renderUsers());
  await lkRoom.connect(data.serverUrl,data.token,{autoSubscribe:true});
  status('اتصال برقرار شد. کنترل‌ها در نوار پایین و کاربران و چت در نوار کناری هستند.','good');
  renderUsers();
  attendance.clear();attendanceStartedAt=Date.now();markAttendance(lkRoom.localParticipant);Array.from(lkRoom.remoteParticipants.values()).forEach(markAttendance);renderAttendance();
  if(isHost){$('koc-attendance-export').style.display='inline-block';refreshParticipants();window.clearInterval(window.kocRosterTimer);window.kocRosterTimer=window.setInterval(refreshParticipants,10000);}
  handRaised=false;updateHandButton();
  try{await toggleMic(true);}catch(e){status('به کلاس متصل شدی، اما دسترسی میکروفون داده نشد: '+e.message,'bad');}
  try{await toggleCam(true);}catch(e){status('به کلاس متصل شدی؛ اجازه دوربین داده نشد. می‌توانی بعداً دوباره تلاش کنی.','bad');}
 }catch(e){if(lkRoom){try{await lkRoom.disconnect()}catch(_){}lkRoom=null;}$('koc-live').style.display='none';$('koc-entry').style.display='';status('اتصال به کلاس ناموفق بود: '+e.message,'bad');console.error('Kavosh LiveKit connection:',e);}
}
function tileFor(id,name){const safe=String(id).replace(/[^a-zA-Z0-9_-]/g,'_');let tile=$('koc-tile-'+safe);if(!tile){tile=document.createElement('div');tile.id='koc-tile-'+safe;tile.className='koc-tile';const label=document.createElement('div');label.className='koc-tile-name';tile.appendChild(label);$('koc-videos').appendChild(tile);}tile.querySelector('.koc-tile-name').textContent=name||id;return tile;}
function attachTrack(track,id,name){const tile=tileFor(id,name);const el=track.attach();if(track.kind==='audio')el.autoplay=true;tile.appendChild(el);}
function detachTrack(track){try{track.detach().forEach(el=>el.remove());}catch(_){}}
function removeTile(id){const safe=String(id).replace(/[^a-zA-Z0-9_-]/g,'_');const el=$('koc-tile-'+safe);if(el)el.remove();}

async function sendRoomSignal(message){
 if(!lkRoom)throw new Error('ابتدا باید به کلاس متصل شوی.');
 const bytes=new TextEncoder().encode(JSON.stringify(message));
 await lkRoom.localParticipant.publishData(bytes,{reliable:true});
}
async function toggleRaiseHand(){
 if(!lkRoom)return;
 const nextState=!handRaised;
 try{
  await sendRoomSignal({raised:nextState,name:lkRoom.localParticipant.name||'شرکت‌کننده'});
  handRaised=nextState;updateHandButton();
  status(handRaised?'دستت بالا رفت؛ میزبان درخواستت را می‌بیند.':'درخواست صحبت لغو شد.','good');
 }catch(e){status('ارسال وضعیت بالا بردن دست ناموفق بود: '+e.message,'bad');}
}
function updateHandButton(){
 const btn=$('koc-hand');if(!btn)return;
 btn.classList.toggle('hand-raised',handRaised);
 btn.setAttribute('aria-pressed',String(handRaised));
 btn.textContent='✋';btn.title=handRaised?'لغو درخواست صحبت':'بالا بردن دست';
}
const incomingFiles = new Map();
let currentAssetUrl = null, assetRotation = 0;
function showClassAsset(file,name,mime){
 if(currentAssetUrl)URL.revokeObjectURL(currentAssetUrl);
 currentAssetUrl=URL.createObjectURL(file);assetRotation=0;
 const box=$('koc-stage-asset');if(!box)return;
 box.innerHTML='';
 const title=document.createElement('div');title.className='koc-tile-name';title.textContent=name;box.appendChild(title);
 let view;
 if(mime.startsWith('image/')){view=document.createElement('img');view.alt=name;view.src=currentAssetUrl;view.id='koc-shared-asset-view';}
 else if(mime.startsWith('video/')){view=document.createElement('video');view.controls=true;view.autoplay=false;view.src=currentAssetUrl;view.id='koc-shared-asset-view';}
 else if(mime==='application/pdf'){view=document.createElement('iframe');view.src=currentAssetUrl;view.style.cssText='width:100%;height:65vh;border:0;background:white';}
 else {view=document.createElement('a');view.href=currentAssetUrl;view.download=name;view.textContent='دریافت فایل '+name;view.style.cssText='display:inline-block;padding:20px;color:#c4b5fd';}
 box.appendChild(view);
 const tools=document.createElement('div');tools.className='koc-asset-tools';
 const download=document.createElement('a');download.href=currentAssetUrl;download.download=name;download.textContent='دریافت فایل';download.className='koc-control';tools.appendChild(download);
 if(mime.startsWith('image/')){const rotate=document.createElement('button');rotate.textContent='چرخاندن تصویر';rotate.onclick=()=>{assetRotation=(assetRotation+90)%360;view.style.transform='rotate('+assetRotation+'deg)';};tools.appendChild(rotate);const zoomIn=document.createElement('button');zoomIn.textContent='بزرگ‌نمایی +';zoomIn.onclick=()=>{const z=Number(view.dataset.zoom||1)+.1;view.dataset.zoom=z;view.style.scale=String(z);};tools.appendChild(zoomIn);const zoomOut=document.createElement('button');zoomOut.textContent='کوچک‌نمایی −';zoomOut.onclick=()=>{const z=Math.max(.5,Number(view.dataset.zoom||1)-.1);view.dataset.zoom=z;view.style.scale=String(z);};tools.appendChild(zoomOut);}
 if(isHost){const remove=document.createElement('button');remove.textContent='برداشتن از صحنه';remove.onclick=()=>{box.classList.remove('show');box.innerHTML='';if(currentAssetUrl)URL.revokeObjectURL(currentAssetUrl);currentAssetUrl=null;};tools.appendChild(remove);}
 box.appendChild(tools);box.classList.add('show');
}
async function uploadClassFile(){
 if(!isHost||!lkRoom)return;
 const input=$('koc-file-input'),file=input&&input.files&&input.files[0];if(!file)return status('ابتدا یک فایل انتخاب کن.','bad');
 if(file.size>5*1024*1024)return status('حداکثر حجم فایل ۵ مگابایت است.','bad');
 try{
  const bytes=new Uint8Array(await file.arrayBuffer());const id='f'+Date.now()+Math.random().toString(36).slice(2);
  const chunkSize=8000,total=Math.ceil(bytes.length/chunkSize);
  await sendRoomSignal({type:'koc-file-start',id,name:file.name,mime:file.type||'application/octet-stream',size:file.size,total});
  for(let i=0;i<total;i++){
   const part=bytes.subarray(i*chunkSize,Math.min(bytes.length,(i+1)*chunkSize));
   let binary='';for(let j=0;j<part.length;j++)binary+=String.fromCharCode(part[j]);
   await sendRoomSignal({type:'koc-file-chunk',id,index:i,data:btoa(binary)});
  }
  showClassAsset(file,file.name,file.type||'application/octet-stream');status('فایل برای همهٔ افراد حاضر ارسال شد.','good');input.value='';
 }catch(e){status('ارسال فایل ناموفق بود: '+e.message,'bad');}
}
async function receiveClassFile(data){
 if(data.type==='koc-file-start'){
  if(!data.id||!Number.isInteger(data.total)||data.total<1||data.total>700||data.size>5*1024*1024)return;
  incomingFiles.set(data.id,{name:String(data.name||'file').slice(0,160),mime:String(data.mime||'application/octet-stream'),size:data.size,total:data.total,chunks:[]});return;
 }
 if(data.type==='koc-file-chunk'){
  const item=incomingFiles.get(data.id);if(!item||!Number.isInteger(data.index)||data.index<0||data.index>=item.total)return;
  try{const raw=atob(data.data);const bytes=new Uint8Array(raw.length);for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);item.chunks[data.index]=bytes;}catch(_){return;}
  if(item.chunks.filter(Boolean).length===item.total){
   const blob=new Blob(item.chunks,{type:item.mime});if(blob.size===item.size)showClassAsset(blob,item.name,item.mime);
   incomingFiles.delete(data.id);
  }
 }
}
function handleRoomData(payload,participant){
 let data;try{data=JSON.parse(new TextDecoder().decode(payload));}catch(_){return;}
 if(!data||!participant)return;
 if(data.type==='koc-file-start'||data.type==='koc-file-chunk'){receiveClassFile(data);return;}
 if(data.type==='koc-board-line'){drawBoardSegment(data.from,data.to,data.tool==='eraser');return;}
 if(data.type==='koc-board-clear'){clearBoard(false);return;}
 if(data.type==='koc-hand'){
  if(data.raised)raisedHands.set(participant.identity,{name:data.name||participant.name||participant.identity});
  else raisedHands.delete(participant.identity);
  renderRaisedHands();
  return;
 }
 if(data.type==='koc-chat'&&typeof data.text==='string'){
  const message=data.text.trim().slice(0,1000);
  if(message)appendChatMessage(participant.name||participant.identity,message,false);
 }
}
function initBoard(){
 const canvas=$('koc-board-canvas');if(!canvas||canvas.dataset.ready)return;canvas.dataset.ready='1';
 const resize=()=>{const ratio=window.devicePixelRatio||1;const rect=canvas.getBoundingClientRect();const old=document.createElement('canvas');old.width=canvas.width;old.height=canvas.height;old.getContext('2d').drawImage(canvas,0,0);canvas.width=Math.max(1,Math.floor(rect.width*ratio));canvas.height=Math.max(1,Math.floor(360*ratio));const ctx=canvas.getContext('2d');ctx.scale(ratio,ratio);ctx.fillStyle='#fff';ctx.fillRect(0,0,rect.width,360);if(old.width&&old.height)ctx.drawImage(old,0,0,old.width,old.height,0,0,rect.width,360);};
 resize();window.kocResizeBoard=resize;window.addEventListener('resize',resize);
 const point=e=>{const r=canvas.getBoundingClientRect();return{x:Math.max(0,Math.min(1,(e.clientX-r.left)/r.width)),y:Math.max(0,Math.min(1,(e.clientY-r.top)/r.height))};};
 canvas.addEventListener('pointerdown',e=>{if(!lkRoom)return;boardDrawing=true;boardLastPoint=point(e);canvas.setPointerCapture(e.pointerId);});
 canvas.addEventListener('pointermove',e=>{if(!boardDrawing||!boardLastPoint)return;const next=point(e);drawBoardSegment(boardLastPoint,next,canvas.dataset.tool==='eraser');if(Date.now()-boardLastSentAt>35){sendRoomSignal({type:'koc-board-line',from:boardLastPoint,to:next,tool:canvas.dataset.tool||'pen'}).catch(()=>{});boardLastSentAt=Date.now();}boardLastPoint=next;});
 const stop=()=>{boardDrawing=false;boardLastPoint=null;};canvas.addEventListener('pointerup',stop);canvas.addEventListener('pointercancel',stop);canvas.dataset.tool='pen';
}
function setBoardTool(tool){const canvas=$('koc-board-canvas');if(!canvas)return;canvas.dataset.tool=tool;status(tool==='eraser'?'پاک‌کن تخته فعال شد.':'قلم تخته فعال شد.','good');}
function drawBoardSegment(from,to,eraser){const canvas=$('koc-board-canvas');if(!canvas||!from||!to)return;const ctx=canvas.getContext('2d');const r=canvas.getBoundingClientRect();ctx.save();ctx.strokeStyle=eraser?'#ffffff':'#172554';ctx.lineWidth=eraser?22:3;ctx.lineCap='round';ctx.lineJoin='round';ctx.beginPath();ctx.moveTo(from.x*r.width,from.y*r.height);ctx.lineTo(to.x*r.width,to.y*r.height);ctx.stroke();ctx.restore();}
function clearBoard(broadcast=true){const canvas=$('koc-board-canvas');if(!canvas)return;const ctx=canvas.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);if(broadcast&&lkRoom)sendRoomSignal({type:'koc-board-clear'}).catch(()=>{});}
function markAttendance(participant,left=false){if(!participant)return;const id=participant.identity;const old=attendance.get(id)||{name:participant.name||id,joinedAt:Date.now(),leftAt:null};old.name=participant.name||old.name||id;if(left)old.leftAt=Date.now();else if(!old.leftAt)old.leftAt=null;attendance.set(id,old);renderAttendance();}
function renderAttendance(){const box=$('koc-attendance-summary');if(!box)return;const rows=Array.from(attendance.values());box.textContent=rows.length?rows.map(p=>(p.leftAt?'◯ ':'● ')+p.name+' — '+new Date(p.joinedAt).toLocaleTimeString('fa-IR')).join(' | '):'هنوز داده‌ای ثبت نشده است.';}
function exportAttendance(){if(!isHost)return;const rows=[['نام','زمان ورود','زمان خروج'],...Array.from(attendance.values()).map(p=>[p.name,new Date(p.joinedAt).toISOString(),p.leftAt?new Date(p.leftAt).toISOString():'هنوز حاضر'])];const csv='\\uFEFF'+rows.map(row=>row.map(v=>'"'+String(v).replace(/"/g,'""')+'"').join(',')).join('\\r\\n');const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='kavosh-attendance-'+roomName+'.csv';a.click();URL.revokeObjectURL(url);}
function toggleClassRecording(){
 if(classRecorder&&classRecorder.state==='recording'){classRecorder.stop();return;}
 if(!lkRoom||!window.MediaRecorder)return status('ضبط در این مرورگر پشتیبانی نمی‌شود.','bad');
 const tracks=[];const pubs=lkRoom.localParticipant.trackPublications;
 if(pubs&&typeof pubs.values==='function')for(const pub of pubs.values())if(pub.track&&pub.track.mediaStreamTrack&&pub.track.mediaStreamTrack.readyState==='live')tracks.push(pub.track.mediaStreamTrack);
 if(!tracks.length)return status('ابتدا میکروفون، دوربین یا اشتراک صفحه را فعال کن.','bad');
 try{const stream=new MediaStream(tracks);const mime=['video/webm;codecs=vp9,opus','video/webm;codecs=vp8,opus','video/webm'].find(t=>MediaRecorder.isTypeSupported(t));classRecorder=new MediaRecorder(stream,mime?{mimeType:mime}:undefined);recordingChunks=[];classRecorder.ondataavailable=e=>{if(e.data&&e.data.size)recordingChunks.push(e.data);};classRecorder.onstop=()=>{const blob=new Blob(recordingChunks,{type:classRecorder.mimeType||'video/webm'});const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download='kavosh-local-recording-'+Date.now()+'.webm';a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);recordingChunks=[];$('koc-record').textContent='⏺️';$('koc-record').classList.remove('active');status('ضبط رسانه‌های ارسالی همین دستگاه ذخیره شد. برای ضبط همه شرکت‌کنندگان به ضبط سمت سرور نیاز است.','good');};classRecorder.start(1000);$('koc-record').textContent='⏹️';$('koc-record').classList.add('active');status('ضبط رسانه‌های این دستگاه آغاز شد.','good');}catch(e){status('شروع ضبط ناموفق بود: '+e.message,'bad');}
}
function renderRaisedHands(){
 const box=$('koc-hands');if(!box)return;
 if(!raisedHands.size){box.classList.remove('show');box.textContent='';return;}
 const names=Array.from(raisedHands.values()).map(x=>x.name);
 box.classList.add('show');
 box.textContent='✋ درخواست صحبت ('+names.length+'): '+names.join('، ');
}


async function hostApi(path,body){
 return api(path,{room:roomName,ownerKey:ownerKey||sessionStorage.getItem('koc-owner-'+roomName),...body});
}
async function refreshParticipants(){
 if(!isHost||!lkRoom)return;
 try{
  const data=await hostApi('participants',{});
  renderParticipants(data.participants||[]);
  const active=new Set((data.participants||[]).map(p=>p.identity));
  (data.participants||[]).forEach(p=>markAttendance(p));
  attendance.forEach((entry,id)=>{if(!active.has(id)&&!entry.leftAt)markAttendance({identity:id,name:entry.name},true);});
 }catch(e){const box=$('koc-participants');if(box)box.textContent=e.message;}
}
function renderParticipants(items){
 const box=$('koc-participants');if(!box)return;
 box.textContent='';
 if(!items.length){box.textContent='هنوز شرکت‌کننده‌ای وارد کلاس نشده است.';return;}
 items.forEach(p=>{
  const row=document.createElement('div');row.className='koc-participant';
  const name=document.createElement('div');name.className='koc-participant-name';name.textContent=p.name||p.identity;
  const controls=document.createElement('div');controls.className='koc-perms';
  [['canPublish','اجازه میکروفون/دوربین'],['canSubscribe','دریافت صدا و تصویر'],['canPublishData','ارسال پیام/داده']].forEach(([key,label])=>{
   const btn=document.createElement('button');const enabled=!p.permissions||p.permissions[key]!==false;
   btn.classList.toggle('off',!enabled);btn.textContent=(enabled?'✓ ':'× ')+label;
   btn.onclick=()=>changePermission(p,key,!enabled,btn);controls.appendChild(btn);
  });
  const kick=document.createElement('button');kick.className='kick';kick.textContent='خارج‌کردن';
  kick.onclick=()=>removeParticipant(p);controls.appendChild(kick);
  row.append(name,controls);box.appendChild(row);
 });
}
async function changePermission(participant,key,value,button){
 button.disabled=true;
 try{
  const current=participant.permissions||{canPublish:true,canSubscribe:true,canPublishData:true};
  const permissions={...current,[key]:value};
  await hostApi('permissions',{identity:participant.identity,permissions});
  participant.permissions=permissions;
  button.classList.toggle('off',!value);
  const label=key==='canPublish'?'اجازه میکروفون/دوربین':key==='canSubscribe'?'دریافت صدا و تصویر':'ارسال پیام/داده';
  button.textContent=(value?'✓ ':'× ')+label;
  status('دسترسی '+label+' برای '+(participant.name||participant.identity)+' '+(value?'فعال':'لغو')+' شد.','good');
 }catch(e){status(e.message,'bad');}
 finally{button.disabled=false;}
}
async function removeParticipant(participant){
 if(!confirm('شرکت‌کننده «'+(participant.name||participant.identity)+'» از کلاس خارج شود؟'))return;
 try{await hostApi('remove-participant',{identity:participant.identity});status('شرکت‌کننده از کلاس خارج شد.','good');refreshParticipants();}
 catch(e){status(e.message,'bad');}
}


function showSidePanel(which){if(which==='chat')$('koc-chat-input').focus();}
function renderUsers(){
 const box=$('koc-users-list');if(!box||!lkRoom)return;
 box.textContent='';
 const people=[lkRoom.localParticipant,...Array.from(lkRoom.remoteParticipants.values())];
 people.forEach(p=>{
  const row=document.createElement('div');row.className='koc-user-row';
  const dot=document.createElement('span');dot.className='koc-user-dot';
  const label=document.createElement('span');label.textContent=(p.name||p.identity)+(p.identity===lkRoom.localParticipant.identity?' (شما)':'');
  row.append(dot,label);box.appendChild(row);
 });
}
function appendChatMessage(name,text,isMine){
 const box=$('koc-chat-messages');if(!box)return;
 const item=document.createElement('div');item.className='koc-chat-msg';
 const author=document.createElement('b');author.textContent=isMine?'شما':name;
 const body=document.createElement('span');body.textContent=String(text||'');
 item.append(author,body);box.appendChild(item);box.scrollTop=box.scrollHeight;
}
async function sendChatMessage(event){
 event.preventDefault();if(!lkRoom)return;
 const input=$('koc-chat-input');const text=input.value.trim();if(!text)return;
 try{
  const bytes=new TextEncoder().encode(JSON.stringify({type:'koc-chat',text}));
  await lkRoom.localParticipant.publishData(bytes,{reliable:true});
  appendChatMessage(lkRoom.localParticipant.name||'شما',text,true);input.value='';
 }catch(e){status('ارسال پیام انجام نشد: '+e.message,'bad');}
}

async function createClass(){const btn=$('koc-create');btn.disabled=true;try{status('در حال ساخت کلاس…');const d=await api('create',{name:$('koc-host-name').value.trim()});inviteUrl=d.inviteUrl;$('koc-room').value=d.room;await connect(d,true);}catch(e){status(e.message,'bad');}finally{btn.disabled=false;}}
async function joinClass(){const btn=$('koc-join');btn.disabled=true;try{const code=roomFromInput($('koc-room').value);if(!code)throw new Error('کد یا لینک کلاس را وارد کن.');const d=await api('join',{room:code,name:$('koc-guest-name').value.trim()});d.room=code;inviteUrl=location.origin+'/?class='+encodeURIComponent(code);await connect(d,false);}catch(e){status(e.message,'bad');}finally{btn.disabled=false;}}
async function toggleMic(force){if(!lkRoom)return;const enabled=force===true?true:!lkRoom.localParticipant.isMicrophoneEnabled;await lkRoom.localParticipant.setMicrophoneEnabled(enabled);$('koc-mic').classList.toggle('active',enabled);$('koc-mic').textContent=enabled?'🎙️':'🔇';$('koc-mic').title=enabled?'خاموش‌کردن میکروفون':'روشن‌کردن میکروفون';$('koc-mic').title=enabled?'خاموش‌کردن میکروفون':'روشن‌کردن میکروفون';}
async function toggleCam(force){if(!lkRoom)return;const enabled=force===true?true:!lkRoom.localParticipant.isCameraEnabled;await lkRoom.localParticipant.setCameraEnabled(enabled);$('koc-cam').classList.toggle('active',enabled);$('koc-cam').textContent=enabled?'📷':'🚫';$('koc-cam').title=enabled?'خاموش‌کردن دوربین':'روشن‌کردن دوربین';$('koc-cam').title=enabled?'خاموش‌کردن دوربین':'روشن‌کردن دوربین';}
async function shareScreen(){if(!lkRoom)return;try{await lkRoom.localParticipant.setScreenShareEnabled(true);status('اشتراک‌گذاری صفحه فعال شد.','good');}catch(e){status('اشتراک صفحه در این مرورگر/دستگاه پشتیبانی نشد یا اجازه داده نشد: '+e.message,'bad');}}
async function copyInvite(){const u=inviteUrl||location.href;try{await navigator.clipboard.writeText(u);status('لینک دعوت کپی شد.','good');}catch(_){status('لینک دعوت: '+u,'good');}}
async function endClass(){if(!isHost||!roomName)return;try{await api('end',{room:roomName,ownerKey:ownerKey||sessionStorage.getItem('koc-owner-'+roomName)});status('کلاس با موفقیت پایان یافت.','good');await leave();}catch(e){status(e.message,'bad');}}
async function leave(){window.clearInterval(window.kocRosterTimer);if(classRecorder&&classRecorder.state==='recording')classRecorder.stop();if(lkRoom){try{await lkRoom.disconnect();}catch(_){}lkRoom=null;}localTracks.forEach(t=>{try{t.stop()}catch(_){}});localTracks=[];$('koc-videos').innerHTML='';raisedHands.clear();renderRaisedHands();handRaised=false;updateHandButton();$('koc-live').style.display='none';$('koc-entry').style.display='';roomName='';ownerKey=null;isHost=false;}
window.openKavoshOnlineClass=open;
})();