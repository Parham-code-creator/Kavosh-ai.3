(function () {
  'use strict';
  if (window.__KAVOSH_TOOLS_READY__) return;
  window.__KAVOSH_TOOLS_READY__ = true;

  var style = document.createElement('style');
  style.textContent = [
    '#kvt-launch{position:fixed;left:18px;bottom:88px;z-index:90;border:1px solid rgba(56,189,248,.35);background:linear-gradient(135deg,#0369a1,#6d28d9);color:#fff;border-radius:16px;padding:11px 15px;font:700 13px Vazirmatn,sans-serif;box-shadow:0 10px 30px #02061780;cursor:pointer}',
    '#kvt-overlay{position:fixed;inset:0;z-index:150;background:#020617c9;backdrop-filter:blur(8px);display:none;align-items:center;justify-content:center;padding:12px}',
    '#kvt-overlay.open{display:flex}#kvt-panel{width:min(980px,100%);max-height:94vh;overflow:auto;background:linear-gradient(145deg,#0f172a,#111827);border:1px solid #334155;border-radius:22px;color:#e2e8f0;box-shadow:0 24px 80px #0009;font:13px Vazirmatn,sans-serif}',
    '.kvt-head{position:sticky;top:0;background:#0f172af2;z-index:2;display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid #334155}',
    '.kvt-head h2{font-size:16px;font-weight:800;margin:0}.kvt-close{background:#1e293b;color:#cbd5e1;border:0;border-radius:10px;padding:7px 12px;cursor:pointer}',
    '.kvt-tabs{display:flex;gap:7px;overflow:auto;padding:12px 14px;border-bottom:1px solid #1e293b}.kvt-tab,.kvt-btn{border:1px solid #475569;background:#1e293b;color:#e2e8f0;border-radius:10px;padding:8px 12px;cursor:pointer;white-space:nowrap}.kvt-tab.active,.kvt-btn.primary{background:linear-gradient(135deg,#0369a1,#6d28d9);border-color:transparent;color:#fff}',
    '.kvt-body{padding:16px}.kvt-view{display:none}.kvt-view.active{display:block}.kvt-card{background:#172033;border:1px solid #334155;border-radius:16px;padding:14px}.kvt-muted{color:#94a3b8}.kvt-input{width:100%;background:#0b1220;border:1px solid #475569;color:#f8fafc;border-radius:10px;padding:9px;font:inherit;min-width:0}.kvt-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.kvt-row{display:flex;align-items:center;gap:9px;flex-wrap:wrap}.kvt-row>*{min-width:0}.kvt-range{width:100%;accent-color:#38bdf8}.kvt-label{display:block;font-size:12px;color:#cbd5e1;margin:8px 0 4px}.kvt-result{font-size:26px;font-weight:800;direction:ltr;text-align:left;overflow-wrap:anywhere;padding:10px;color:#7dd3fc}.kvt-video-stage{position:relative;background:#020617;border-radius:14px;overflow:hidden;min-height:180px;display:grid;place-items:center}.kvt-video-stage video{max-width:100%;max-height:48vh;object-fit:contain}.kvt-video-caption{position:absolute;bottom:12px;left:8px;right:8px;text-align:center;font-weight:800;color:white;text-shadow:0 2px 6px #000;pointer-events:none}.kvt-control{background:#0b1220;border:1px solid #334155;border-radius:12px;padding:9px}.kvt-control label{display:block;font-size:11px;color:#cbd5e1;margin-bottom:4px}.kvt-notice{border:1px solid #334155;background:#111c2d;border-radius:12px;padding:11px;margin:8px 0}.kvt-notice small{color:#94a3b8}.kvt-presets{display:flex;gap:6px;flex-wrap:wrap}.kvt-status{font-size:12px;color:#7dd3fc;min-height:20px;margin-top:8px}',
    '@media(max-width:600px){#kvt-launch{left:10px;bottom:78px;padding:9px 12px}#kvt-panel{max-height:96vh;border-radius:16px}.kvt-grid{grid-template-columns:1fr}.kvt-body{padding:10px}.kvt-video-stage video{max-height:34vh}}'
  ].join('');
  document.head.appendChild(style);

  var overlay=document.createElement('div');
  overlay.id='kvt-overlay';
  overlay.innerHTML='<section id="kvt-panel" role="dialog" aria-modal="true" aria-label="ابزارهای کاوش"><header class="kvt-head"><h2>ابزارهای کاوش</h2><button class="kvt-close" id="kvt-close" type="button">بستن ✕</button></header><nav class="kvt-tabs"><button class="kvt-tab active" data-view="calc">ماشین‌حساب</button><button class="kvt-tab" data-view="notices">اعلان‌ها</button><button class="kvt-tab" data-view="video">کاوش ویدیو</button></nav><main class="kvt-body"><section class="kvt-view active" id="kvt-calc"><div class="kvt-card"><div class="kvt-muted">محاسبهٔ امن؛ بدون اجرای کد</div><input id="kvt-expression" class="kvt-input" inputmode="decimal" autocomplete="off" placeholder="مثلاً (12 + 8) × 3" style="margin-top:10px;direction:ltr;text-align:left;font-size:19px"><div class="kvt-result" id="kvt-result" aria-live="polite">۰</div><div class="kvt-grid" id="kvt-keypad"></div><div class="kvt-row" style="margin-top:10px"><button class="kvt-btn primary" id="kvt-equal">محاسبه =</button><button class="kvt-btn" id="kvt-clear">پاک کردن</button><button class="kvt-btn" id="kvt-back">⌫</button></div><p class="kvt-muted" style="margin-top:10px">عملگرها: + − × ÷، توان ^، پرانتز و درصد %</p></div></section><section class="kvt-view" id="kvt-notices"><div class="kvt-row" style="justify-content:space-between"><div><b>اعلان‌های حساب</b><div class="kvt-muted">آخرین اعلان‌های ثبت‌شده برای کاربر</div></div><button class="kvt-btn primary" id="kvt-refresh-notices">بروزرسانی</button></div><div id="kvt-notice-list" style="margin-top:12px" aria-live="polite">در حال دریافت…</div><div class="kvt-status" id="kvt-notice-status"></div></section><section class="kvt-view" id="kvt-video"><div class="kvt-grid"><div class="kvt-card"><label class="kvt-label">بارگذاری ویدیو</label><input id="kvt-file" class="kvt-input" type="file" accept="video/*"><div class="kvt-video-stage" style="margin-top:10px"><video id="kvt-preview" controls playsinline></video><div class="kvt-video-caption" id="kvt-caption"></div></div><div class="kvt-row" style="margin-top:10px"><button class="kvt-btn" id="kvt-reset">بازنشانی تنظیمات</button><button class="kvt-btn primary" id="kvt-export">خروجی ویدیو</button></div><div class="kvt-status" id="kvt-video-status">برای شروع یک ویدیو انتخاب کنید.</div><a id="kvt-download" class="kvt-btn primary" style="display:none;margin-top:8px;text-decoration:none" download="kavosh-edited.webm">دانلود ویدیوی ویرایش‌شده</a></div><div class="kvt-card"><b>تنظیمات تصویر</b><div id="kvt-sliders"></div><label class="kvt-label">فیلترهای آماده</label><div class="kvt-presets" id="kvt-presets"><button class="kvt-btn" data-preset="normal">عادی</button><button class="kvt-btn" data-preset="cinema">سینمایی</button><button class="kvt-btn" data-preset="mono">سیاه‌وسفید</button><button class="kvt-btn" data-preset="vintage">نوستالژی</button><button class="kvt-btn" data-preset="vivid">پررنگ</button><button class="kvt-btn" data-preset="cool">سرد</button></div><div class="kvt-grid" style="margin-top:10px"><div><label class="kvt-label">چرخش</label><select class="kvt-input" id="kvt-rotate"><option value="0">۰°</option><option value="90">۹۰°</option><option value="180">۱۸۰°</option><option value="270">۲۷۰°</option></select></div><div><label class="kvt-label">سرعت پخش</label><select class="kvt-input" id="kvt-speed"><option value=".25">۰٫۲۵×</option><option value=".5">۰٫۵×</option><option value="1" selected>۱×</option><option value="1.5">۱٫۵×</option><option value="2">۲×</option><option value="3">۳×</option></select></div></div><div class="kvt-row" style="margin-top:8px"><label><input type="checkbox" id="kvt-flip-h"> آینه افقی</label><label><input type="checkbox" id="kvt-flip-v"> آینه عمودی</label><label><input type="checkbox" id="kvt-mute"> بی‌صدا</label></div><label class="kvt-label">برش زمانی (ثانیه)</label><div class="kvt-grid"><input id="kvt-trim-start" class="kvt-input" type="number" min="0" step=".1" value="0" placeholder="شروع"><input id="kvt-trim-end" class="kvt-input" type="number" min="0" step=".1" placeholder="پایان"></div><label class="kvt-label">متن روی ویدیو</label><input id="kvt-overlay-text" class="kvt-input" maxlength="80" placeholder="متن دلخواه یا واترمارک"><label class="kvt-label">اندازه متن</label><input id="kvt-text-size" class="kvt-range" type="range" min="14" max="64" value="28"></div></div><p class="kvt-muted" style="margin-top:10px">خروجی در مرورگر و با فرمت WebM ساخته می‌شود. برای فایل‌های طولانی، تب را باز نگه دارید.</p></section></main></section>';
  document.body.appendChild(overlay);
  var launcher=document.createElement('button');
  launcher.id='kvt-launch'; launcher.type='button'; launcher.textContent='✦ ابزارها';
  document.body.appendChild(launcher);

  function openTools(){overlay.classList.add('open');}
  function closeTools(){overlay.classList.remove('open');}
  launcher.addEventListener('click',openTools);
  document.getElementById('kvt-close').addEventListener('click',closeTools);
  overlay.addEventListener('click',function(e){if(e.target===overlay)closeTools();});
  document.addEventListener('keydown',function(e){if(e.key==='Escape')closeTools();});
  overlay.querySelectorAll('.kvt-tab').forEach(function(b){b.addEventListener('click',function(){
    overlay.querySelectorAll('.kvt-tab').forEach(function(x){x.classList.toggle('active',x===b);});
    overlay.querySelectorAll('.kvt-view').forEach(function(x){x.classList.toggle('active',x.id==='kvt-'+b.dataset.view);});
    if(b.dataset.view==='notices')loadNotices();
  });});

  function parseExpression(input){
    var s=String(input).replace(/[۰-۹]/g,function(c){return String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c));}).replace(/٫/g,'.').replace(/[×x]/g,'*').replace(/÷/g,'/').replace(/−/g,'-').replace(/٪/g,'%').replace(/\s+/g,'');
    if(!s || !/^[0-9+\-*/().%^]+$/.test(s)) throw new Error('عبارت نامعتبر است');
    var i=0;
    function expr(){var v=term();while(s[i]==='+'||s[i]==='-'){var op=s[i++],r=term();v=op==='+'?v+r:v-r;}return v;}
    function term(){var v=power();while(s[i]==='*'||s[i]==='/'){var op=s[i++],r=power();if(op==='/'&&r===0)throw new Error('تقسیم بر صفر ممکن نیست');v=op==='*'?v*r:v/r;}return v;}
    function power(){var v=unary();if(s[i]==='^'){i++;v=Math.pow(v,power());}return v;}
    function unary(){if(s[i]==='+'){i++;return unary();}if(s[i]==='-'){i++;return -unary();}return atom();}
    function atom(){if(s[i]==='('){i++;var v=expr();if(s[i]!==')')throw new Error('پرانتز بسته نشده است');i++;return v;}var start=i;while(/[0-9.]/.test(s[i]||''))i++;if(start===i)throw new Error('عدد مورد انتظار است');var n=Number(s.slice(start,i));if(!Number.isFinite(n))throw new Error('عدد نامعتبر است');if(s[i]==='%'){i++;n/=100;}return n;}
    var result=expr();if(i!==s.length||!Number.isFinite(result))throw new Error('عبارت قابل محاسبه نیست');return result;
  }
  var exprInput=document.getElementById('kvt-expression'), resultEl=document.getElementById('kvt-result');
  function calculate(){try{var v=parseExpression(exprInput.value);resultEl.textContent=v.toLocaleString('fa-IR',{maximumFractionDigits:10});resultEl.dataset.raw=String(v);}catch(e){resultEl.textContent=e.message;delete resultEl.dataset.raw;}}
  var keys=['7','8','9','÷','4','5','6','×','1','2','3','−','0','.','%','+','(',')','^','/','*'];
  var keypad=document.getElementById('kvt-keypad');
  keys.forEach(function(k){var b=document.createElement('button');b.type='button';b.className='kvt-btn';b.textContent=k;b.addEventListener('click',function(){exprInput.value+=k;exprInput.focus();});keypad.appendChild(b);});
  document.getElementById('kvt-equal').addEventListener('click',calculate);
  document.getElementById('kvt-clear').addEventListener('click',function(){exprInput.value='';resultEl.textContent='۰';});
  document.getElementById('kvt-back').addEventListener('click',function(){exprInput.value=exprInput.value.slice(0,-1);});
  exprInput.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();calculate();}});

  function currentUser(){
    var keys=['kavosh_current_user','kavosh_user','currentUser'];
    for(var i=0;i<keys.length;i++){try{var u=JSON.parse(localStorage.getItem(keys[i])||'null');if(u)return u.username||u.uid||u.id||'guest';}catch(e){}}
    return 'guest';
  }
  function esc(v){return String(v==null?'':v).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
  async function loadNotices(){
    var list=document.getElementById('kvt-notice-list'),status=document.getElementById('kvt-notice-status');
    list.textContent='در حال دریافت اعلان‌ها…';status.textContent='';
    try{
      var response=await fetch('/api/notifications?user='+encodeURIComponent(currentUser()),{credentials:'same-origin'});
      if(!response.ok)throw new Error('HTTP '+response.status);
      var data=await response.json(),items=Array.isArray(data.items)?data.items:[];
      if(!items.length){list.innerHTML='<div class="kvt-card kvt-muted">اعلان تازه‌ای وجود ندارد.</div>';return;}
      list.innerHTML=items.slice().reverse().map(function(n){return '<article class="kvt-notice"><div>'+esc(n.text||n.title||'اعلان جدید')+'</div><small>'+esc(n.ts?new Date(n.ts).toLocaleString('fa-IR'):'')+'</small></article>';}).join('');
    }catch(e){list.innerHTML='<div class="kvt-card">دریافت اعلان‌ها ناموفق بود. اتصال سرور را بررسی کنید.</div>';status.textContent=e.message;}
  }
  document.getElementById('kvt-refresh-notices').addEventListener('click',loadNotices);

  var video=document.getElementById('kvt-preview'), fileInput=document.getElementById('kvt-file'), videoUrl=null;
  var defaults={brightness:100,contrast:100,saturation:100,hue:0,sepia:0,grayscale:0,blur:0};
  var values=Object.assign({},defaults);
  var controls=[['brightness','روشنایی',0,200,1,'%'],['contrast','کنتراست',0,200,1,'%'],['saturation','اشباع رنگ',0,250,1,'%'],['hue','چرخش رنگ',-180,180,1,'°'],['sepia','قهوه‌ای',0,100,1,'%'],['grayscale','سیاه‌وسفید',0,100,1,'%'],['blur','تاری',0,10,.1,'px']];
  var sliders=document.getElementById('kvt-sliders');
  controls.forEach(function(c){
    var wrap=document.createElement('div');wrap.className='kvt-control';
    var label=document.createElement('label');label.textContent=c[1]+' · '+c[0];
    var range=document.createElement('input');range.className='kvt-range';range.type='range';range.min=c[2];range.max=c[3];range.step=c[4];range.value=defaults[c[0]]==null?c[2]:defaults[c[0]];
    var val=document.createElement('span');val.className='kvt-muted';val.textContent=range.value+c[5];
    range.addEventListener('input',function(){values[c[0]]=Number(range.value);val.textContent=range.value+c[5];applyVideoStyle();});
    wrap.appendChild(label);wrap.appendChild(range);wrap.appendChild(val);sliders.appendChild(wrap);
  });
  function filterString(){return 'brightness('+values.brightness+'%) contrast('+values.contrast+'%) saturate('+values.saturation+'%) hue-rotate('+values.hue+'deg) sepia('+values.sepia+'%) grayscale('+values.grayscale+'%) blur('+values.blur+'px)';}
  function applyVideoStyle(){
    var rotate=Number(document.getElementById('kvt-rotate').value);
    var sx=document.getElementById('kvt-flip-h').checked?-1:1,sy=document.getElementById('kvt-flip-v').checked?-1:1;
    video.style.filter=filterString();video.style.transform='rotate('+rotate+'deg) scale('+sx+','+sy+')';
    video.playbackRate=Number(document.getElementById('kvt-speed').value)||1;
    video.muted=document.getElementById('kvt-mute').checked;
    document.getElementById('kvt-caption').textContent=document.getElementById('kvt-overlay-text').value;
    document.getElementById('kvt-caption').style.fontSize=document.getElementById('kvt-text-size').value+'px';
  }
  ['kvt-rotate','kvt-flip-h','kvt-flip-v','kvt-speed','kvt-mute','kvt-overlay-text','kvt-text-size'].forEach(function(id){document.getElementById(id).addEventListener('input',applyVideoStyle);});
  document.getElementById('kvt-presets').addEventListener('click',function(e){
    var p=e.target.dataset.preset;if(!p)return;
    var presets={normal:defaults,cinema:{brightness:95,contrast:125,saturation:115,hue:0,sepia:8,grayscale:0,blur:0},mono:{brightness:100,contrast:115,saturation:0,hue:0,sepia:0,grayscale:100,blur:0},vintage:{brightness:105,contrast:90,saturation:80,hue:-8,sepia:35,grayscale:0,blur:0},vivid:{brightness:105,contrast:115,saturation:165,hue:0,sepia:0,grayscale:0,blur:0},cool:{brightness:100,contrast:105,saturation:110,hue:18,sepia:0,grayscale:0,blur:0}};
    values=Object.assign({},presets[p]);sliders.querySelectorAll('input[type=range]').forEach(function(r){var key=controls.find(function(c){return c[0]===r.parentElement.querySelector('label').textContent.split(' · ')[1];});if(key)r.value=values[key[0]];r.dispatchEvent(new Event('input'));});applyVideoStyle();
  });
  fileInput.addEventListener('change',function(){
    var f=fileInput.files&&fileInput.files[0];if(!f)return;
    if(!f.type.startsWith('video/')){alert('لطفاً یک فایل ویدیویی انتخاب کنید.');return;}
    if(videoUrl)URL.revokeObjectURL(videoUrl);videoUrl=URL.createObjectURL(f);video.src=videoUrl;video.load();
    video.onloadedmetadata=function(){document.getElementById('kvt-trim-start').value=0;document.getElementById('kvt-trim-end').value=Number.isFinite(video.duration)?video.duration.toFixed(1):'';document.getElementById('kvt-video-status').textContent='ویدیو آمادهٔ ویرایش است.';};
    applyVideoStyle();document.getElementById('kvt-download').style.display='none';
  });
  document.getElementById('kvt-reset').addEventListener('click',function(){
    values=Object.assign({},defaults);sliders.querySelectorAll('input[type=range]').forEach(function(r,i){r.value=defaults[controls[i][0]];r.dispatchEvent(new Event('input'));});
    ['kvt-rotate','kvt-speed'].forEach(function(id){document.getElementById(id).value=id==='kvt-speed'?'1':'0';});
    ['kvt-flip-h','kvt-flip-v','kvt-mute'].forEach(function(id){document.getElementById(id).checked=false;});
    document.getElementById('kvt-overlay-text').value='';applyVideoStyle();
  });
  function canvasFilter(){return filterString();}
  document.getElementById('kvt-export').addEventListener('click',async function(){
    var status=document.getElementById('kvt-video-status'),download=document.getElementById('kvt-download');
    if(!video.src||!video.videoWidth){status.textContent='ابتدا یک ویدیو بارگذاری کنید.';return;}
    if(!window.MediaRecorder||!HTMLCanvasElement.prototype.captureStream){status.textContent='مرورگر شما خروجی‌گیری ویدیویی را پشتیبانی نمی‌کند.';return;}
    var start=Math.max(0,Number(document.getElementById('kvt-trim-start').value)||0);
    var end=Number(document.getElementById('kvt-trim-end').value)||video.duration;
    if(end<=start||start>=video.duration){status.textContent='بازهٔ برش زمانی معتبر نیست.';return;}
    var rotate=Number(document.getElementById('kvt-rotate').value),sw=video.videoWidth,sh=video.videoHeight;
    var canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
    canvas.width=(rotate%180)?sh:sw;canvas.height=(rotate%180)?sw:sh;
    var stream=canvas.captureStream(30),audioTracks=[];
    try{if(video.captureStream)audioTracks=video.captureStream().getAudioTracks();}catch(e){}
    if(!document.getElementById('kvt-mute').checked)audioTracks.forEach(function(t){stream.addTrack(t);});
    var mime=['video/webm;codecs=vp9,opus','video/webm;codecs=vp8,opus','video/webm'].find(function(m){return MediaRecorder.isTypeSupported(m);})||'';
    var recorder;try{recorder=new MediaRecorder(stream,mime?{mimeType:mime}:undefined);}catch(e){status.textContent='ساخت خروجی در این مرورگر ممکن نشد.';return;}
    var chunks=[],caption=document.getElementById('kvt-overlay-text').value,textSize=Number(document.getElementById('kvt-text-size').value)||28;
    var speed=Number(document.getElementById('kvt-speed').value)||1,flipX=document.getElementById('kvt-flip-h').checked,flipY=document.getElementById('kvt-flip-v').checked;
    var stopped=false,frameId=0;
    function draw(){
      if(stopped)return;
      ctx.save();ctx.clearRect(0,0,canvas.width,canvas.height);ctx.filter=canvasFilter();
      ctx.translate(canvas.width/2,canvas.height/2);ctx.rotate(rotate*Math.PI/180);ctx.scale(flipX?-1:1,flipY?-1:1);
      ctx.drawImage(video,-sw/2,-sh/2,sw,sh);ctx.filter='none';
      if(caption){ctx.font='bold '+textSize+'px Vazirmatn,Arial';ctx.textAlign='center';ctx.textBaseline='bottom';ctx.lineWidth=3;ctx.strokeStyle='rgba(0,0,0,.8)';ctx.fillStyle='#fff';ctx.strokeText(caption,0,canvas.height/2-18,canvas.width-30);ctx.fillText(caption,0,canvas.height/2-18,canvas.width-30);}
      ctx.restore();frameId=requestAnimationFrame(draw);
    }
    try{
      video.pause();if(Math.abs(video.currentTime-start)>.05){await new Promise(function(resolve,reject){video.onseeked=resolve;video.onerror=reject;video.currentTime=start;});}
      video.playbackRate=speed;video.muted=document.getElementById('kvt-mute').checked;
      recorder.ondataavailable=function(e){if(e.data&&e.data.size)chunks.push(e.data);};
      recorder.onstop=function(){
        stopped=true;cancelAnimationFrame(frameId);stream.getTracks().forEach(function(t){t.stop();});
        var blob=new Blob(chunks,{type:recorder.mimeType||'video/webm'}),url=URL.createObjectURL(blob);
        if(download.dataset.url)URL.revokeObjectURL(download.dataset.url);
        download.href=url;download.dataset.url=url;download.style.display='inline-block';
        status.textContent='خروجی آماده شد · '+(blob.size/1024/1024).toFixed(2)+' مگابایت';
        video.pause();video.muted=false;applyVideoStyle();
      };
      recorder.start(250);draw();await video.play();
      status.textContent='در حال خروجی‌گیری…';
      var check=setInterval(function(){if(video.currentTime>=end||video.ended){clearInterval(check);if(recorder.state!=='inactive')recorder.stop();}},100);
      recorder.onerror=function(){clearInterval(check);stopped=true;status.textContent='هنگام خروجی‌گیری خطا رخ داد.';};
    }catch(e){stopped=true;cancelAnimationFrame(frameId);try{if(recorder.state!=='inactive')recorder.stop();}catch(x){}status.textContent='خروجی‌گیری ناموفق بود: '+e.message;}
  });
  loadNotices();
})();