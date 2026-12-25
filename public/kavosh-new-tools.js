(() => {
  'use strict';
  const $ = (s, r=document) => r.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const style = document.createElement('style');
  style.textContent = `
  #kavosh-new-tools{position:fixed;inset:0;z-index:99999;background:#020617;display:none;align-items:stretch;justify-content:stretch;padding:0;color:#e2e8f0;font-family:inherit;overflow:auto}
  #kavosh-new-tools.open{display:flex} #kavosh-new-tools .kn-panel{width:100%;min-height:100dvh;overflow:auto;background:#0f172a;border:0;border-radius:0;box-shadow:none}
  #kavosh-new-tools .kn-head{display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid #334155;position:sticky;top:0;background:#0f172a;z-index:5}
  #kavosh-new-tools .kn-body{padding:clamp(14px,3vw,28px);max-width:1180px;margin:0 auto;width:100%} #kavosh-new-tools .kn-tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px}
  #kavosh-new-tools .kn-home{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr));gap:16px;max-width:900px;margin:5vh auto}
  #kavosh-new-tools .kn-home-card{min-height:170px;text-align:right;display:flex;flex-direction:column;justify-content:space-between;gap:18px;padding:22px;border:1px solid #334155;border-radius:18px;background:linear-gradient(145deg,#1e293b,#0f172a);cursor:pointer}
  #kavosh-new-tools .kn-home-card strong{font-size:18px} #kavosh-new-tools .kn-backbar{display:flex;align-items:center;gap:12px;margin:0 0 18px;padding-bottom:14px;border-bottom:1px solid #334155}
  #kavosh-new-tools .kn-backbar button{background:#1e293b}
  #kavosh-new-tools button,#kavosh-new-tools input,#kavosh-new-tools select,#kavosh-new-tools textarea{font:inherit}
  #kavosh-new-tools button{border:1px solid #475569;background:#1e293b;color:#e2e8f0;border-radius:9px;padding:8px 12px;cursor:pointer}
  #kavosh-new-tools button.active,#kavosh-new-tools .primary{background:#0369a1;border-color:#0284c7}
  #kavosh-new-tools input,#kavosh-new-tools select,#kavosh-new-tools textarea{background:#020617;color:#e2e8f0;border:1px solid #475569;border-radius:8px;padding:8px;max-width:100%}
  #kavosh-new-tools .kn-view{display:none} #kavosh-new-tools .kn-view.active{display:block}
  #kavosh-new-tools .kn-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}
  #kavosh-new-tools .kn-field{display:flex;flex-direction:column;gap:6px;font-size:13px}
  #kavosh-new-tools .kn-card{background:#1e293b88;border:1px solid #334155;border-radius:12px;padding:12px}
  #kavosh-new-tools .kn-video-wrap{background:#020617;border-radius:12px;overflow:hidden;text-align:center}
  #kavosh-new-tools video{max-width:100%;max-height:48vh}
  #kavosh-new-tools .kn-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
  #kavosh-new-tools .kn-keypad{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-top:12px}
  #kavosh-new-tools .kn-keypad button{min-height:48px;font-size:17px;font-weight:700;touch-action:manipulation}
  #kavosh-new-tools .kn-keypad .kn-key-action{background:#475569}
  #kavosh-new-tools .kn-keypad .kn-key-equals{background:#0369a1;border-color:#0284c7}
  #kavosh-new-tools #kn-result{font-size:18px;font-weight:700;overflow-wrap:anywhere;min-height:28px}
  #kavosh-new-tools .kn-muted{color:#94a3b8;font-size:12px}
  @media(max-width:600px){#kavosh-new-tools .kn-body{padding:12px}#kavosh-new-tools .kn-home{margin:2vh auto}#kavosh-new-tools .kn-home-card{min-height:130px}}
  `;
  document.head.appendChild(style);
  const root = document.createElement('div');
  root.id = 'kavosh-new-tools';
  root.innerHTML = `<section class="kn-panel" role="dialog" aria-modal="true" aria-label="ابزارهای کاوش">
    <header class="kn-head"><strong>صفحه اختصاصی ابزارهای کاوش</strong><button type="button" data-close><i class="fa-solid fa-arrow-right"></i> بازگشت به سایت</button></header>
    <div class="kn-body">
      <section class="kn-home" data-home>
        <button type="button" class="kn-home-card" data-open-view="calc"><strong><i class="fa-solid fa-calculator" style="color:#38bdf8"></i> ماشین‌حساب</strong><span class="kn-muted">محاسبه عبارت‌های ریاضی، درصد و توان</span><span>ورود به ماشین‌حساب ←</span></button>
        <button type="button" class="kn-home-card" data-open-view="notice"><strong><i class="fa-solid fa-bell" style="color:#a78bfa"></i> اعلان‌ها</strong><span class="kn-muted">مشاهده و به‌روزرسانی اعلان‌های حساب</span><span>ورود به اعلان‌ها ←</span></button>
        <button type="button" class="kn-home-card" data-open-view="video"><strong><i class="fa-solid fa-film" style="color:#34d399"></i> ویرایشگر ویدیو</strong><span class="kn-muted">فیلتر، برش، چرخش، سرعت و خروجی ویدیو</span><span>ورود به ویرایشگر ←</span></button>
        <button type="button" class="kn-home-card" data-kavosh-action="chat"><strong><i class="fa-solid fa-comments" style="color:#38bdf8"></i> چت هوش مصنوعی</strong><span class="kn-muted">شروع گفت‌وگوی تازه با دستیار کاوش</span><span>رفتن به چت ←</span></button>
        <button type="button" class="kn-home-card" data-kavosh-action="image"><strong><i class="fa-solid fa-image" style="color:#c084fc"></i> استودیو تصویر</strong><span class="kn-muted">ساخت تصویر با توضیح متنی</span><span>ورود به تولید تصویر ←</span></button>
        <button type="button" class="kn-home-card" data-kavosh-action="pdf"><strong><i class="fa-solid fa-file-pdf" style="color:#fb7185"></i> آپلود و تحلیل PDF</strong><span class="kn-muted">افزودن فایل PDF به گفت‌وگو برای بررسی و پرسش</span><span>انتخاب فایل PDF ←</span></button>
        <button type="button" class="kn-home-card" data-kavosh-action="programming"><strong><i class="fa-solid fa-code" style="color:#fbbf24"></i> دستیار برنامه‌نویسی</strong><span class="kn-muted">تولید، توضیح و رفع اشکال کد</span><span>شروع کمک برنامه‌نویسی ←</span></button>
        <button type="button" class="kn-home-card" data-kavosh-action="news"><strong><i class="fa-solid fa-newspaper" style="color:#60a5fa"></i> اخبار کاوش</strong><span class="kn-muted">نمایش خبرهای تازه از سرویس اخبار</span><span>مشاهده اخبار ←</span></button>
        <button type="button" class="kn-home-card" data-kavosh-action="ticket"><strong><i class="fa-solid fa-headset" style="color:#34d399"></i> تیکت و پشتیبانی</strong><span class="kn-muted">ثبت و پیگیری درخواست پشتیبانی</span><span>ثبت درخواست ←</span></button>
        <button type="button" class="kn-home-card" data-kavosh-action="class"><strong><i class="fa-solid fa-video" style="color:#a78bfa"></i> کلاس آنلاین</strong><span class="kn-muted">ساخت کلاس یا ورود با لینک دعوت</span><span>ورود به کلاس ←</span></button>
        <button type="button" class="kn-home-card" data-kavosh-action="videos"><strong><i class="fa-solid fa-circle-play" style="color:#2dd4bf"></i> کاوش ویدیو</strong><span class="kn-muted">مشاهده و بارگذاری ویدیوها</span><span>ورود به ویدیوها ←</span></button>
      </section>
      <section class="kn-view" data-view="calc"><div class="kn-backbar"><button type="button" data-back><i class="fa-solid fa-arrow-right"></i> بازگشت به ابزارها</button><strong>ماشین‌حساب</strong></div><div class="kn-card" style="max-width:760px;margin:auto">
        <label class="kn-field">عبارت ریاضی<input id="kn-expression" dir="ltr" inputmode="decimal" autocomplete="off" placeholder="مثلاً (12 + 8) × 3" /></label>
        <div class="kn-keypad" dir="ltr" aria-label="کلیدهای ماشین‌حساب">
          <button type="button" data-key="clear" class="kn-key-action">AC</button><button type="button" data-key="back">⌫</button><button type="button" data-key="(">(</button><button type="button" data-key=")">)</button>
          <button type="button" data-key="7">7</button><button type="button" data-key="8">8</button><button type="button" data-key="9">9</button><button type="button" data-key="/">÷</button>
          <button type="button" data-key="4">4</button><button type="button" data-key="5">5</button><button type="button" data-key="6">6</button><button type="button" data-key="*">×</button>
          <button type="button" data-key="1">1</button><button type="button" data-key="2">2</button><button type="button" data-key="3">3</button><button type="button" data-key="-">−</button>
          <button type="button" data-key="sign">±</button><button type="button" data-key="0">0</button><button type="button" data-key="00">00</button><button type="button" data-key="+">+</button>
          <button type="button" data-key=".">.</button><button type="button" data-key="%">%</button><button type="button" data-key="^">xʸ</button><button type="button" data-key="=" class="primary kn-key-equals">=</button>
        </div>
        <p id="kn-result" aria-live="polite">نتیجه اینجا نمایش داده می‌شود.</p><p class="kn-muted">عملگرهای مجاز: + − × ÷، پرانتز، درصد و توان.</p>
      </div></section>
      <section class="kn-view" data-view="notice"><div class="kn-backbar"><button type="button" data-back><i class="fa-solid fa-arrow-right"></i> بازگشت به ابزارها</button><strong>اعلان‌ها</strong></div><div class="kn-card">
        <div class="kn-row"><strong>اعلان‌های حساب</strong><button id="kn-notice-refresh">بروزرسانی</button></div><p class="kn-muted">این بخش فقط اعلان‌های ثبت‌شده برای حساب شما و اعلان‌های عمومی را نمایش می‌دهد.</p>
        <div id="kn-notice-list" style="display:grid;gap:8px;margin-top:14px">در حال دریافت اعلان‌ها…</div>
      </div></section>
      <section class="kn-view" data-view="video"><div class="kn-backbar"><button type="button" data-back><i class="fa-solid fa-arrow-right"></i> بازگشت به ابزارها</button><strong>ویرایشگر ویدیو</strong></div><div class="kn-card">
        <div class="kn-row"><label class="kn-field">انتخاب ویدیو<input id="kn-video-file" type="file" accept="video/*"></label><label class="kn-field">کیفیت خروجی<select id="kn-quality"><option value="720">720p</option><option value="1080">1080p (در صورت پشتیبانی مرورگر)</option><option value="480">480p</option></select></label></div>
        <div class="kn-video-wrap" style="margin:12px 0"><video id="kn-video" controls playsinline></video></div>
        <div class="kn-grid">
          <label class="kn-field">روشنایی <input data-filter="brightness" type="range" min="0" max="200" value="100"></label>
          <label class="kn-field">کنتراست <input data-filter="contrast" type="range" min="0" max="200" value="100"></label>
          <label class="kn-field">اشباع <input data-filter="saturate" type="range" min="0" max="250" value="100"></label>
          <label class="kn-field">دمای رنگ <input data-filter="sepia" type="range" min="0" max="100" value="0"></label>
          <label class="kn-field">سرعت پخش <select id="kn-speed"><option value=".5">۰٫۵×</option><option value="1" selected>۱×</option><option value="1.5">۱٫۵×</option><option value="2">۲×</option></select></label>
          <label class="kn-field">چرخش <select id="kn-rotate"><option value="0">۰°</option><option value="90">۹۰°</option><option value="180">۱۸۰°</option><option value="270">۲۷۰°</option></select></label>
          <label class="kn-field">رنگ و ته‌رنگ <input data-filter="hue-rotate" type="range" min="-180" max="180" value="0"></label>
          <label class="kn-field">برش کادر (%) <input id="kn-crop" type="range" min="0" max="30" value="0"></label>
          <label class="kn-field">آینه‌ای‌کردن <select id="kn-mirror"><option value="none">خاموش</option><option value="horizontal">افقی</option><option value="vertical">عمودی</option><option value="both">هر دو</option></select></label>
          <label class="kn-field">جهت پخش <select id="kn-direction"><option value="forward">عادی</option><option value="reverse">معکوس (بی‌صدا)</option></select></label>
          <label class="kn-field">بلندی صدای پیش‌نمایش <input id="kn-volume" type="range" min="0" max="100" value="100"></label>
          <label class="kn-field">حالت رنگ <select id="kn-preset"><option value="custom">سفارشی</option><option value="cinema">سینمایی</option><option value="mono">سیاه‌وسفید</option><option value="nostalgia">نوستالژی</option><option value="vivid">پررنگ</option></select></label>
          <label class="kn-field">شروع برش (ثانیه)<input id="kn-start" type="number" min="0" step=".1" value="0"></label>
          <label class="kn-field">پایان برش (ثانیه)<input id="kn-end" type="number" min="0" step=".1" placeholder="انتهای ویدیو"></label>
          <label class="kn-field">متن روی ویدیو<input id="kn-overlay" maxlength="80" placeholder="متن یا واترمارک"></label>
          <label class="kn-field">صدا<select id="kn-audio"><option value="on">حفظ صدای ویدیو</option><option value="off">خروجی بی‌صدا</option></select></label>
        </div>
        <div class="kn-row" style="margin-top:14px"><button id="kn-undo">واگرد</button><button id="kn-redo">ازنو</button><button id="kn-reset">بازنشانی تنظیمات</button><button class="primary" id="kn-export">پردازش و دانلود ویدیو</button><span id="kn-export-status" class="kn-muted" aria-live="polite">فایل فقط در مرورگر شما پردازش می‌شود.</span></div>
        <p class="kn-muted" style="margin-top:8px">پیش‌نمایش فیلترها و چرخش زنده است. خروجی از قابلیت ضبط تصویر مرورگر استفاده می‌کند؛ پشتیبانی فرمت به مرورگر بستگی دارد. برای فایل‌های بزرگ، دستگاه باید توان پردازش کافی داشته باشد.</p>
      </div></section>
    </div></section>`;
  document.body.appendChild(root);
  const home=root.querySelector('[data-home]');
  const views=[...root.querySelectorAll('[data-view]')];
  const showHome=()=>{home.style.display='grid';views.forEach(v=>v.classList.remove('active'));};
  const openView=name=>{home.style.display='none';views.forEach(v=>v.classList.toggle('active',v.dataset.view===name));if(name==='notice')refreshNotices();};
  const open = () => { showHome();root.classList.add('open'); };
  function runKavoshAction(action){
    close();
    if(action==='chat'){ if(typeof setModeAndFocus==='function')setModeAndFocus('text'); else document.querySelector('#user-input')?.focus(); return; }
    if(action==='image'){ if(typeof setModeAndFocus==='function')setModeAndFocus('image'); return; }
    if(action==='pdf'){ const input=document.getElementById('file-attach-input');if(input){input.setAttribute('accept','.pdf,application/pdf');input.click();setTimeout(()=>input.setAttribute('accept','image/*,.txt,.md,.json,.csv,.js,.ts,.py,.html,.css,.pdf'),1000);}return; }
    if(action==='programming'){ if(typeof setModeAndFocus==='function')setModeAndFocus('text');const input=document.getElementById('user-input');if(input){input.value='در نقش دستیار برنامه‌نویسی عمل کن. کد زیر یا مسئله برنامه‌نویسی من را تحلیل کن، راه‌حل امن و قابل اجرا بده و مراحل را توضیح بده.\\n\\n';input.focus();input.dispatchEvent(new Event('input',{bubbles:true}));}return; }
    if(action==='ticket'){ if(typeof openTicketModal==='function')openTicketModal();else alert('بخش پشتیبانی در این صفحه در دسترس نیست.');return; }
    if(action==='class'){ if(typeof window.openKavoshOnlineClass==='function')window.openKavoshOnlineClass();return; }
    if(action==='news'||action==='videos'){
      if(typeof window.openV2Tools==='function')window.openV2Tools();
      const tab=document.querySelector('.v2tab[data-tab="'+(action==='news'?'news':'more')+'"]');if(tab)tab.click();
      if(action==='news'&&typeof window.v2LoadNews==='function')window.v2LoadNews();
      if(action==='videos'&&typeof window.v2Videos==='function')window.v2Videos();
    }
  }
  root.addEventListener('click',e=>{const action=e.target.closest('[data-kavosh-action]');if(action)runKavoshAction(action.dataset.kavoshAction);});
  window.openKavoshNewTools = open;
  const close = () => root.classList.remove('open');
  root.addEventListener('click', e => {
    if(e.target===root || e.target.closest('[data-close]')) close();
    const card=e.target.closest('[data-open-view]');if(card)openView(card.dataset.openView);
    if(e.target.closest('[data-back]'))showHome();
  });
  function addLauncher(){
    const modal=document.getElementById('v2-tools-modal');
    if(!modal || modal.querySelector('[data-kavosh-tools-launch]')) return;
    const header=modal.querySelector('h3');
    if(!header) return;
    const btn=document.createElement('button');
    btn.type='button'; btn.dataset.kavoshToolsLaunch='1'; btn.textContent='ماشین‌حساب، اعلان‌ها و کاوش ویدیو';
    btn.className='px-3 py-2 rounded-lg bg-sky-700 text-white text-xs';
    btn.style.margin='10px 14px';
    btn.addEventListener('click',open);
    header.parentElement.insertAdjacentElement('afterend',btn);
  }
  addLauncher();
  document.addEventListener('DOMContentLoaded',addLauncher);
  const safeMath = expr => {
    const s=String(expr).replace(/[۰-۹]/g,c=>'۰۱۲۳۴۵۶۷۸۹'.indexOf(c)).replace(/,/g,'.').replace(/[×x]/g,'*').replace(/÷/g,'/').replace(/−/g,'-').replace(/٪/g,'%').replace(/\s+/g,'');
    if(!s || !/^[0-9.+\-*/()%^]+$/.test(s)) throw Error('عبارت نامعتبر است.');
    let i=0;
    const atom=()=>{let v;if(s[i]==='+'){i++;return atom();}if(s[i]==='-'){i++;return -atom();}
      if(s[i]==='('){i++;v=add();if(s[i++]!==')')throw Error('پرانتزها کامل نیستند.');}
      else {const m=s.slice(i).match(/^(?:\d+(?:\.\d*)?|\.\d+)/);if(!m)throw Error('عدد نامعتبر است.');v=Number(m[0]);i+=m[0].length;}
      if(s[i]==='%'){i++;v/=100;}return v;};
    const power=()=>{let a=atom();if(s[i]==='^'){i++;a=Math.pow(a,power());}return a;};
    const mul=()=>{let a=power();while(s[i]==='*'||s[i]==='/'){const op=s[i++],b=power();a=op==='*'?a*b:a/b;}return a;};
    const add=()=>{let a=mul();while(s[i]==='+'||s[i]==='-'){const op=s[i++],b=mul();a=op==='+'?a+b:a-b;}return a;};
    const value=add();if(i!==s.length||!Number.isFinite(value))throw Error('نتیجه قابل محاسبه نیست.');return value;
  };
  const expression=$('#kn-expression',root), result=$('#kn-result',root);
  const calculate=()=>{try{result.textContent='نتیجه: '+new Intl.NumberFormat('fa-IR',{maximumFractionDigits:10}).format(safeMath(expression.value));}catch(e){result.textContent=e.message;}};
  const clearCalc=()=>{expression.value='';result.textContent='';};
  root.querySelector('.kn-keypad').addEventListener('click',e=>{
    const button=e.target.closest('button[data-key]');if(!button)return;
    const key=button.dataset.key;
    if(key==='='){calculate();return;}
    if(key==='clear'){clearCalc();expression.focus();return;}
    if(key==='back'){expression.value=expression.value.slice(0,-1);expression.focus();return;}
    if(key==='sign'){const value=expression.value.trim();if(value)expression.value=value.startsWith('-(')&&value.endsWith(')')?value.slice(2,-1):'-('+value+')';else expression.value='-';expression.focus();return;}
    expression.value+=key;expression.focus();
  });
  $('#kn-calc',root).onclick=calculate;
  $('#kn-clear',root).onclick=clearCalc;
  expression.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();calculate();}else if(e.key==='Escape'){e.preventDefault();clearCalc();}});
  async function refreshNotices(){
    const list=$('#kn-notice-list',root); list.textContent='در حال دریافت…';
    try{
      const user=encodeURIComponent(localStorage.getItem('kavosh_user')||localStorage.getItem('username')||'');
      const r=await fetch('/api/notifications?user='+user); if(!r.ok) throw Error('HTTP '+r.status);
      const d=await r.json(); const items=d.items||[];
      list.innerHTML=items.length?items.slice().reverse().map(n=>'<article class="kn-card"><div>'+esc(n.text)+'</div><small class="kn-muted">'+(n.ts?new Date(n.ts).toLocaleString('fa-IR'):'')+'</small></article>').join(''):'اعلانی ثبت نشده است.';
    }catch(e){list.textContent='دریافت اعلان‌ها ناموفق بود: '+e.message;}
  }
  $('#kn-notice-refresh',root).onclick=refreshNotices;
  const video=$('#kn-video',root); let objectUrl=null, raf=0, history=[], historyAt=-1, restoring=false;
  const readSettings=()=>{const o={};root.querySelectorAll('[data-filter],#kn-rotate,#kn-crop,#kn-mirror,#kn-direction,#kn-speed,#kn-volume,#kn-preset,#kn-start,#kn-end,#kn-overlay,#kn-audio,#kn-quality').forEach(x=>o[x.id||x.dataset.filter]=x.value);return o;};
  const applySettings=o=>{restoring=true;Object.keys(o).forEach(k=>{const x=root.querySelector('#'+CSS.escape(k))||root.querySelector('[data-filter="'+k+'"]');if(x)x.value=o[k];});restoring=false;video.playbackRate=Number($('#kn-speed',root).value)||1;video.volume=Number($('#kn-volume',root).value)/100;syncPreview();};
  const saveHistory=()=>{if(restoring)return;const snap=readSettings();history=history.slice(0,historyAt+1);history.push(snap);if(history.length>60)history.shift();historyAt=history.length-1;};
  const filters=()=>['brightness','contrast','saturate','sepia','hue-rotate'].map(k=>{const x=$('[data-filter="'+k+'"]',root);return k+'('+x.value+(k==='hue-rotate'?'deg':'%')+')';}).join(' ');
  function syncPreview(){video.style.filter=filters();video.style.transform='rotate('+$('#kn-rotate',root).value+'deg) scaleX('+(['horizontal','both'].includes($('#kn-mirror',root).value)?'-1':'1')+') scaleY('+(['vertical','both'].includes($('#kn-mirror',root).value)?'-1':'1')+')';video.style.clipPath='inset('+$('#kn-crop',root).value+'%)';}
  root.querySelectorAll('[data-filter],#kn-rotate,#kn-crop,#kn-mirror,#kn-direction,#kn-speed,#kn-volume,#kn-preset,#kn-start,#kn-end,#kn-overlay,#kn-audio,#kn-quality').forEach(x=>{x.addEventListener('input',()=>{syncPreview();if(x.id==='kn-volume')video.volume=Number(x.value)/100;if(x.id==='kn-preset')applyPreset(x.value);saveHistory();});x.addEventListener('change',()=>{if(x.id==='kn-speed')video.playbackRate=Number(x.value);if(x.id==='kn-preset'){applyPreset(x.value);saveHistory();}});});
  function applyPreset(name){const presets={cinema:{brightness:95,contrast:120,saturate:85,sepia:8,'hue-rotate':-4},mono:{brightness:100,contrast:112,saturate:0,sepia:0,'hue-rotate':0},nostalgia:{brightness:105,contrast:92,saturate:78,sepia:35,'hue-rotate':-8},vivid:{brightness:105,contrast:115,saturate:155,sepia:0,'hue-rotate':0}};if(!presets[name])return;Object.keys(presets[name]).forEach(k=>$('[data-filter="'+k+'"]',root).value=presets[name][k]);syncPreview();}
  $('#kn-speed',root).onchange=e=>video.playbackRate=Number(e.target.value);
  video.addEventListener('loadedmetadata',()=>{ $('#kn-end',root).value=Number.isFinite(video.duration)?video.duration.toFixed(2):''; video.playbackRate=Number($('#kn-speed',root).value)||1; });
  video.addEventListener('error',()=>{ $('#kn-export-status',root).textContent='خواندن این فایل ویدیویی ممکن نشد؛ فرمت فایل را بررسی کنید.'; });
  $('#kn-video-file',root).onchange=e=>{
    const f=e.target.files&&e.target.files[0]; if(!f)return;
    if(objectUrl)URL.revokeObjectURL(objectUrl); objectUrl=URL.createObjectURL(f); video.src=objectUrl; video.load();
    $('#kn-end',root).value=''; $('#kn-start',root).value='0'; syncPreview();
  };
  $('#kn-undo',root).onclick=()=>{if(historyAt>0)applySettings(history[--historyAt]);};
  $('#kn-redo',root).onclick=()=>{if(historyAt<history.length-1)applySettings(history[++historyAt]);};
  $('#kn-reset',root).onclick=()=>{
    root.querySelectorAll('[data-filter]').forEach(x=>x.value=x.dataset.filter==='hue-rotate'?0:100);
    $('[data-filter="sepia"]',root).value=0; $('#kn-rotate',root).value='0'; $('#kn-speed',root).value='1'; $('#kn-overlay',root).value='';
    $('#kn-start',root).value='0'; $('#kn-end',root).value=''; $('#kn-crop',root).value='0'; $('#kn-mirror',root).value='none'; $('#kn-direction',root).value='forward'; $('#kn-volume',root).value='100'; $('#kn-preset',root).value='custom'; $('#kn-audio',root).value='on'; $('#kn-quality',root).value='720'; video.playbackRate=1;video.volume=1;syncPreview();saveHistory();
  };
  saveHistory();
  function drawLoopOnce(canvas,ctx){
    const rot=Number($('#kn-rotate',root).value), w=canvas.width,h=canvas.height;
    ctx.save();ctx.clearRect(0,0,w,h);ctx.filter=filters();ctx.translate(w/2,h/2);ctx.rotate(rot*Math.PI/180);
    const mirror=$('#kn-mirror',root).value;ctx.scale(['horizontal','both'].includes(mirror)?-1:1,['vertical','both'].includes(mirror)?-1:1);
    const swap=rot%180!==0,dw=swap?h:w,dh=swap?w:h,scale=Math.min(w/dw,h/dh),crop=Math.max(0,Math.min(.3,Number($('#kn-crop',root).value)/100));
    ctx.drawImage(video,video.videoWidth*crop,video.videoHeight*crop,video.videoWidth*(1-2*crop),video.videoHeight*(1-2*crop),-dw*scale/2,-dh*scale/2,dw*scale,dh*scale);
    ctx.filter='none';const label=$('#kn-overlay',root).value.trim();if(label){ctx.direction='rtl';ctx.font='bold '+Math.max(18,Math.round(w/28))+'px sans-serif';ctx.textAlign='right';ctx.fillStyle='rgba(255,255,255,.9)';ctx.shadowColor='#000';ctx.shadowBlur=5;ctx.fillText(label,w/2-24,h/2-24);}ctx.restore();
  }
  function drawLoop(canvas,ctx){
    if(video.paused||video.ended)return;
    const rot=Number($('#kn-rotate',root).value), w=canvas.width,h=canvas.height;
    ctx.save();ctx.clearRect(0,0,w,h);ctx.filter=filters();
    ctx.translate(w/2,h/2);ctx.rotate(rot*Math.PI/180);
    const mirror=$('#kn-mirror',root).value;ctx.scale(['horizontal','both'].includes(mirror)?-1:1,['vertical','both'].includes(mirror)?-1:1);
    const swap=rot%180!==0, dw=swap?h:w, dh=swap?w:h;
    const scale=Math.min(w/dw,h/dh), crop=Math.max(0,Math.min(.3,Number($('#kn-crop',root).value)/100));
    const sx=video.videoWidth*crop, sy=video.videoHeight*crop, sw=video.videoWidth*(1-2*crop), sh=video.videoHeight*(1-2*crop);
    ctx.drawImage(video,sx,sy,sw,sh,-dw*scale/2,-dh*scale/2,dw*scale,dh*scale);
    ctx.filter='none';const label=$('#kn-overlay',root).value.trim();
    if(label){ctx.direction='rtl';ctx.font='bold '+Math.max(18,Math.round(w/28))+'px sans-serif';ctx.textAlign='right';ctx.fillStyle='rgba(255,255,255,.9)';ctx.shadowColor='#000';ctx.shadowBlur=5;ctx.fillText(label,w/2-24,h/2-24);}
    ctx.restore();raf=requestAnimationFrame(()=>drawLoop(canvas,ctx));
  }
  let exportBusy=false;
  $('#kn-export',root).onclick=async()=>{
    const status=$('#kn-export-status',root);
    if(exportBusy){status.textContent='یک خروجی در حال پردازش است؛ لطفاً تا پایان صبر کنید.';return;}
    if(!video.src||video.readyState<2||!video.videoWidth){status.textContent='ابتدا یک ویدیوی قابل پخش انتخاب کنید و صبر کنید بارگذاری شود.';return;}
    const usageKey='video-edit-'+(window.crypto&&crypto.randomUUID?crypto.randomUUID():(Date.now()+'-'+Math.random().toString(36).slice(2)));
    try {
      const quotaResponse=await fetch('/api/usage/consume',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({metric:'video_edit',quantity:1,idempotencyKey:usageKey})});
      const quotaData=await quotaResponse.json().catch(()=>({}));
      if(!quotaResponse.ok||!quotaData.ok){status.textContent=quotaData.error||'سهمیه روزانه ویرایش ویدئو تمام شده یا ورود لازم است.';return;}
      status.textContent='سهمیه ثبت شد ('+quotaData.remaining+' بار باقی‌مانده امروز).';
    } catch(error){status.textContent='ثبت سهمیه ویرایش ویدئو ممکن نشد؛ اتصال را بررسی کنید.';return;}
    if(!HTMLCanvasElement.prototype.captureStream||!window.MediaRecorder){status.textContent='مرورگر شما خروجی ویدیویی را پشتیبانی نمی‌کند.';return;}
    const start=Math.max(0,Number($('#kn-start',root).value)||0), enteredEnd=$('#kn-end',root).value.trim(), end=enteredEnd?Number(enteredEnd):video.duration;
    if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start||start>=video.duration||end>video.duration){status.textContent='محدوده برش معتبر نیست؛ پایان باید بعد از شروع و حداکثر برابر مدت ویدیو باشد.';return;}
    const mime=['video/webm;codecs=vp9','video/webm;codecs=vp8','video/webm'].find(t=>MediaRecorder.isTypeSupported(t));
    if(!mime){status.textContent='فرمت خروجی در این مرورگر پشتیبانی نمی‌شود.';return;}
    const quality=Number($('#kn-quality',root).value), factor=Math.min(2,quality/Math.max(video.videoWidth,video.videoHeight));
    const canvas=document.createElement('canvas'), rot=Number($('#kn-rotate',root).value);
    const sw=Math.round(video.videoWidth*factor), sh=Math.round(video.videoHeight*factor);
    canvas.width=rot%180?sh:sw;canvas.height=rot%180?sw:sh;
    const ctx=canvas.getContext('2d');if(!ctx){status.textContent='ساخت بوم پردازش ویدیو در این مرورگر ممکن نشد.';return;}
    let stream;try{stream=canvas.captureStream(30);}catch(err){status.textContent='آغاز ضبط تصویر ممکن نشد: '+err.message;return;}
    let sourceStream=null;
    try{sourceStream=video.captureStream?video.captureStream():null;}catch(_){}
    if($('#kn-audio',root).value==='on'&&$('#kn-direction',root).value!=='reverse'&&sourceStream)sourceStream.getAudioTracks().forEach(t=>stream.addTrack(t));
    let recorder;
    try{recorder=new MediaRecorder(stream,{mimeType:mime});}catch(err){stream.getTracks().forEach(t=>t.stop());if(sourceStream)sourceStream.getTracks().forEach(t=>t.stop());status.textContent='ساخت ضبط‌کننده در این مرورگر ممکن نشد: '+err.message;return;}
    const chunks=[];
    const wasMuted=video.muted, wasVolume=video.volume, wasPlaying=!video.paused;
    const originalTime=video.currentTime, originalRate=video.playbackRate;
    const reverse=$('#kn-direction',root).value==='reverse', speed=Number($('#kn-speed',root).value)||1;
    let finishing=false, renderTimer=0, seekTimer=0, cleaned=false;
    const cleanup=()=>{
      if(cleaned)return;cleaned=true;
      if(renderTimer)clearTimeout(renderTimer);if(seekTimer)clearTimeout(seekTimer);
      cancelAnimationFrame(raf);stream.getTracks().forEach(t=>t.stop());
      if(sourceStream)sourceStream.getTracks().forEach(t=>t.stop());
      video.pause();video.muted=wasMuted;video.volume=wasVolume;video.playbackRate=originalRate;
      if(Number.isFinite(originalTime))video.currentTime=originalTime;
      exportBusy=false;$('#kn-export',root).disabled=false;
      if(wasPlaying)video.play().catch(()=>{});
    };
    recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};
    recorder.onerror=()=>{status.textContent='هنگام ساخت خروجی خطا رخ داد.';finish();};
    recorder.onstop=()=>{
      cleanup();
      if(!chunks.length){status.textContent='خروجی ساخته نشد؛ دوباره با یک فایل کوتاه‌تر یا مرورگر دیگر امتحان کنید.';return;}
      const blob=new Blob(chunks,{type:mime}), url=URL.createObjectURL(blob), a=document.createElement('a');
      a.href=url;a.download='kavosh-video-edit.webm';a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);
      status.textContent='خروجی آماده شد و دانلود آغاز شد.';
    };
    const finish=()=>{if(finishing)return;finishing=true;if(recorder.state!=='inactive')recorder.stop();else cleanup();};
    exportBusy=true;$('#kn-export',root).disabled=true;
    status.textContent='در حال پردازش… تا پایان پخش صبر کنید.';
    video.muted=reverse||$('#kn-audio',root).value==='off';video.volume=Number($('#kn-volume',root).value)/100;video.playbackRate=speed;
    const seek=t=>new Promise((resolve,reject)=>{if(!Number.isFinite(t)||t<0||t>video.duration){reject(Error('زمان انتخاب‌شده خارج از محدوده ویدیو است.'));return;}if(Math.abs(video.currentTime-t)<0.025&&!video.seeking){resolve();return;}let settled=false;const done=()=>{if(settled)return;settled=true;if(seekTimer)clearTimeout(seekTimer);video.removeEventListener('seeked',done);resolve();};video.addEventListener('seeked',done);try{video.currentTime=t;}catch(err){video.removeEventListener('seeked',done);reject(err);return;}seekTimer=setTimeout(()=>{if(settled)return;settled=true;video.removeEventListener('seeked',done);if(Math.abs(video.currentTime-t)<0.15)resolve();else reject(Error('مرورگر نتوانست به فریم درخواستی برسد.'));},1500);});
    if(reverse){
      try{await seek(end);recorder.start(250);}catch(err){status.textContent='شروع پردازش معکوس ناموفق بود: '+err.message;finish();return;}status.textContent='در حال ساخت نسخه معکوس؛ این حالت ممکن است زمان‌بر باشد…';
      const fps=24, total=Math.ceil((end-start)*fps/speed);let frame=0;
      const renderNext=async()=>{try{if(frame>=total||recorder.state==='inactive'){finish();return;}const t=Math.max(start,end-frame/fps*speed);await seek(t);if(recorder.state==='inactive')return;drawLoopOnce(canvas,ctx);frame++;status.textContent='پردازش معکوس: '+Math.round(frame/total*100)+'٪';renderTimer=setTimeout(renderNext,1000/fps);}catch(err){status.textContent='پردازش معکوس ناموفق بود: '+err.message;finish();}};
      renderNext();
    }else{
      try{await seek(start);recorder.start(250);video.play().then(()=>drawLoop(canvas,ctx)).catch(err=>{status.textContent='پخش ویدیو برای خروجی شروع نشد: '+err.message;finish();});}
      catch(err){status.textContent='شروع پردازش ویدیو ناموفق بود: '+err.message;finish();}
      const check=()=>{if(video.currentTime>=end||video.ended)finish();else if(recorder.state!=='inactive')requestAnimationFrame(check);};
      requestAnimationFrame(check);
    }
  };
  window.openKavoshNewTools=open;
})();