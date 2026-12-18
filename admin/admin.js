(function(){
'use strict';
const $=id=>document.getElementById(id), icon=window.Juke.icon;
const esc=x=>String(x==null?'':x).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const sections={overview:['控制室','eq'],queue:['点歌队列','list'],library:['本地曲库','search'],history:['播放记录','repeat'],playlist:['自动歌单','one'],settings:['服务设置','theme'],users:['用户管理','plus'],profile:['我的账号','check']};
sections.branding=['品牌设置','theme'];
sections.downloads=['下载中心','list'];
sections.sources=['音源管理','eq'];
const ownerOnly=['users','settings','branding','downloads','sources'];
let archive={},dlTab='tasks',dlStatus='all',dlQuery='';
const siteName=document.querySelector('meta[name="application-name"]').content;
let me=null,page='',data={},users=[],library={},query='',filter='全部',offset=0,requestNo=0,busy=false,prior,submitModal,toastTimer;
const owner=()=>me&&me.role==='owner';
const role=u=>u.role==='owner'?'超级管理员':'普通管理员';
const fmt=t=>t?new Date(Number(t)).toLocaleString('zh-CN',{hour12:false}):'尚无记录';
const pad=n=>String(n).padStart(2,'0');
function clock(t){t=Math.max(0,Math.floor(t||0));return pad(Math.floor(t/60))+':'+pad(t%60)}
function size(n){return n>=1073741824?(n/1073741824).toFixed(1)+' GB':Math.round((n||0)/1048576)+' MB'}
function notify(label){clearTimeout(toastTimer);$('notice').textContent=label;$('notice').hidden=false;toastTimer=setTimeout(()=>$('notice').hidden=true,3500)}
function button(label,cmd,primary=false,extra=''){return `<button type="button" data-command="${cmd}" class="btn action ${primary?'':'quiet'}" ${extra}>${label}</button>`}
function link(label,slug){return `<a class="link" href="/admin/${slug}">${label}${icon('arrow',16)}</a>`}
const tip=msg=>`<p class="empty">${esc(msg)}</p>`;
const panel=body=>`<section class="surface">${body}</section>`;
function field(key,label,value='',opts=''){return `<label class="entry">${esc(label)}<input class="input" id="${key}" name="${key}" value="${esc(value)}" ${opts}></label>`}
const pwd=(key='password',label='新密码 · 8–128 位',current=false)=>field(key,label,'',`required type="password" minlength="8" maxlength="128" autocomplete="${current?'current-password':'new-password'}"`);
const credentials=()=>pwd()+pwd('confirm','确认密码');
const account=()=>field('account','登录账号','','required minlength="3" maxlength="24" autocapitalize="none" autocomplete="username" spellcheck="false"');
function submit(label){return `<p class="error" role="alert"></p><button class="btn action wide" type="submit">${label}</button>`}
function cover(song,cls=''){let url=String(song.cover||'');if(!/^(https?:\/\/|\/[^/])/.test(url))url='/cover.jpg';return `<img class="${cls}" alt="" loading="lazy" referrerpolicy="no-referrer" src="${esc(url)}">`}
document.addEventListener('error',e=>{if(e.target.tagName==='IMG'&&e.target.getAttribute('src')!=='/cover.jpg')e.target.src='/cover.jpg'},true);
async function api(url,body,method){
 const opts={credentials:'same-origin',cache:'no-store',method:method||(body?'POST':'GET')};
 if(body){opts.headers={'Content-Type':'application/json'};opts.body=JSON.stringify(body)}
 let res;try{res=await fetch('/api/'+url,opts)}catch(e){throw Error('连接失败，请检查网络后重试。')}
 const result=await res.json().catch(()=>null);
 if(res.status===401&&me){me=null;close();auth(false);throw Error('登录已失效，请重新登录。')}
 if(!res.ok||!result)throw Error(result&&result.error||'服务异常，请刷新重试。');
 return result;
}
const action=(name,props={})=>api('admin/action',{action:name,...props});
function replacePath(slug){const path='/admin/'+slug;if(location.pathname!==path)history.replaceState(null,'',path)}
function auth(first){
 archive={};
 requestNo++;page=first?'setup':'login';me=null;data={};users=[];library={};replacePath(page);$('nav').hidden=true;$('nav').innerHTML='';$('shell').className='';$('identity').textContent='';$('logout').hidden=true;
 const title=first?'创建超级管理员':'管理员登录';document.title=title+' · '+siteName;
 $('main').innerHTML=`<div class="surface auth"><div class="auth-art"><strong>${esc(siteName)} · 音乐控制室</strong><div class="record"><img alt="" src="/cover.jpg"></div><span>JUKEBOX　 /　 ADMIN</span></div><form id="authForm"><span class="pill">${first?'首次设置':'管理入口'}</span><h1>${title}</h1><p>${first?'创建首位管理员后才能配置音乐服务。账号支持 3–24 位英文字母、数字、点、短横线与下划线。':'使用后台账号登录，与音乐平台的会员账号无关。'}</p>${account()}${first?credentials():pwd('password','登录密码',true)}${submit(first?'创建账号并进入后台':'登录后台')}</form></div>`;
}
async function init(){
 try{
 const res=await api('auth/me');me=res.user;if(!me)return auth(res.setupRequired);
 let name=location.pathname.split('/')[2];
 if(!Object.prototype.hasOwnProperty.call(sections,name)||(!owner()&&ownerOnly.includes(name)))name='overview';
 $('shell').className='layout';$('identity').textContent=me.account;$('logout').hidden=false;$('nav').hidden=false;
 $('nav').innerHTML='<small>音乐管理</small>'+Object.keys(sections).filter(k=>owner()||!ownerOnly.includes(k)).map(k=>`<a class="nav-item" href="/admin/${k}">${icon(sections[k][1],19)}${sections[k][0]}</a>`).join('');
 await navigate(name,true);
 }catch(e){$('main').innerHTML=panel(tip(e.message)+button('重新连接','init'))}
}
async function navigate(slug,replace=false){
 if(!me)return init();if(!Object.prototype.hasOwnProperty.call(sections,slug)||(!owner()&&ownerOnly.includes(slug)))slug='overview';
 close();page=slug;offset=0;filter='全部';query='';library={};
 dlTab='tasks';dlStatus='all';dlQuery='';archive={};
 if(replace)replacePath(slug);else history.pushState(null,'','/admin/'+slug);
 document.title=sections[slug][0]+' · '+siteName;
 $('nav').querySelectorAll('a').forEach(a=>a.setAttribute('aria-current',a.pathname===location.pathname?'page':'false'));
 window.scrollTo(0,0);if(innerWidth<=800)$('nav').querySelector('[aria-current=page]').scrollIntoView({block:'nearest',inline:'nearest'});
 $('main').innerHTML=tip('正在加载…');await update();
}
async function update(quiet=false){
 if(!me)return;const token=++requestNo;
 try{
  const url=page==='sources'?'sources':page==='downloads'?'archive':page==='branding'?'branding':page==='users'?'users':page==='library'?'library?q='+encodeURIComponent(query):'state';
 const r=page==='profile'?{}:await api('admin/'+url);
 const snapshot=['history','playlist'].includes(page)&&owner()&&token===requestNo?await api('admin/archive').catch(()=>null):null;
 if(page==='library'&&!quiet&&token===requestNo)data=await api('admin/state');
 if(token!==requestNo||!me)return;
 const signature=JSON.stringify([page,filter,offset,query,dlTab,dlStatus,r,snapshot]);
 if(!quiet||signature!==$('main')._last){
   if(quiet&&($('main').contains(document.activeElement)||!$('overlay').hidden||busy||(page==='downloads'&&(dlTab==='settings'||document.querySelector('[data-job-id]:checked')))))return;
   if(page==='users')users=r.users;else if(page==='library')library=r;else if(page==='downloads')archive=r;else if(page!=='profile')data=r;
   if(snapshot)archive=snapshot;
   $('main')._last=signature;render();
 }
 }catch(e){if(token===requestNo&&me){if(quiet)notify(e.message);else $('main').innerHTML=panel(tip(e.message)+button('重新加载','refresh'))}}
}
function render(){
 if(page==='branding')return brandPage();
  const views={overview,queue:queuePage,history:historyPage,playlist,settings,library:libPage,users:userPage,profile,downloads:downloadsPage,sources:sourcesPage};
 $('main').innerHTML=`<div class="between titlebar"><h1>${sections[page][0]}</h1>${page==='users'?button(icon('plus',18)+'新增管理员','newUser',true,'id="newUser"'):page==='profile'?'':button(icon('refresh',16)+'刷新','refresh')}</div>`+views[page]();
 if(page==='settings'&&data.office)$('settingsForm').insertAdjacentHTML('afterend',officeForm());
}
const sourceQuality={
 netease:{standard:'标准',higher:'较高',exhigh:'极高',lossless:'无损',hires:'Hi-Res'},
 qq:{M500:'标准',M800:'高品质',F000:'无损'}
};
const sourceName=s=>s==='netease'?'网易云音乐':s==='qq'?'QQ 音乐':s||'未知音源';
const sourceState=(v,yes,no)=>v===true?yes:v===false?no:'未知';
const sourceTime=t=>Number(t)>0&&Number.isFinite(new Date(Number(t)).getTime())?fmt(t):'未知';
function sourceCard(s,i){
 const cooldown=Number(s.retryAt)>Date.now();
 const state=sourceState(s.enabled,'已启用','已停用');
 const quality=(sourceQuality[s.source]||{})[s.quality];
 const detail=[s.code,s.message].filter(x=>x!=null&&x!=='').join(' · ');
 return panel(`<div class="between wrap"><h2>${esc(sourceName(s.source))}</h2><span class="pill ${s.enabled===true?'':'muted'}">${state}</span></div>
  <p class="copy">音质：${esc(quality?quality+' · '+s.quality:s.quality||'未知')}　缓存：${sourceState(s.cache,'开启','关闭')}</p>
  ${s.blocked?`<p class="error">已阻断：${esc(s.blocked)}</p>`:''}
  ${cooldown?`<p class="error">保护期内暂停检测。${sourceTime(s.retryAt)} 后刷新再试。</p>`:''}
  ${info('登录状态',sourceState(s.loggedIn,'已登录','未登录'))}
  ${info('播放地址',sourceState(s.playable,'可用','不可用'))}
  ${info('接口版本',s.version||'未知')}${info('上次检测',sourceTime(s.checkedAt))}
  ${detail?`<div class="hint"><small>最近状态 · ${sourceTime(s.code?s.at:s.checkedAt)}</small>${esc(detail)}</div>`:''}
  <div class="toolrow end">${button('音源设置','sourceConfig:'+i)}${button('手动检测','sourceCheck:'+i,true,cooldown?'disabled':'')}</div>`);
}
function sourcesPage(){
 const {sources,storage,autoMatch,tracks}=data;
 return `<div class="stacked source-page">
  <div class="between wrap"><p>刷新只读取已有记录。为避免触发平台风控，两次手动检测请至少间隔 30 秒。</p><a class="btn action quiet" href="/login">音源登录</a></div>
  <div class="source-grid">${sources.map(sourceCard).join('')||tip('暂无音源')}</div>
  ${panel(`<form data-source-action="match"><div class="between wrap"><h2>本地智能匹配</h2>
   <button type="submit" class="btn action quiet" role="switch" aria-label="本地智能匹配" aria-checked="${autoMatch===true}" ${typeof autoMatch==='boolean'?'':'disabled'}>${sourceState(autoMatch,'已开启 · 点击关闭','已关闭 · 点击开启')}</button></div>
   <p class="copy">仅当歌名、歌手、专辑、时长完全相同，且本地只有一首符合条件时才自动匹配。原有的本地优先设置仍然适用。</p><p class="error" role="alert"></p></form>`)}
  ${panel(`<form data-source-action="storage"><div class="between wrap"><h2>存储目录</h2><button type="submit" class="btn action quiet">检测存储</button></div><p class="error" role="alert"></p></form>`+
   (storage&&storage.length?storage.map(x=>`<div class="pair"><div class="between wrap"><strong>${esc(x.label)}</strong><span class="${x.ok===false?'danger':''}">${sourceState(x.ok,'通过','失败')}</span></div><small>${esc(x.path||'路径未知')}</small>${x.message?`<p class="copy">${esc(x.message)}</p>`:''}</div>`).join(''):'<p class="copy">暂无存储检测记录。</p>'))}
  ${panel('<h2>歌曲音源</h2>'+(tracks.map(t=>info(esc(t.title||'未知歌曲'),[sourceName(t.source),t.label].filter(Boolean).join(' · '))).join('')||tip('暂无歌曲记录。')))}
 </div>`;
}
async function postSource(payload){
 const r=await api('admin/sources',payload);
 if(r.ok!==true)throw Error(r.error||r.message||'操作失败，请刷新后重试。');
 return r.message||'操作完成';
}
function sourceDialog(op,s){
 const {source,sample}=s,name=sourceName(source);
 if(op==='sourceCheck'){
  if(Number(s.retryAt)>Date.now())throw Error('保护期内暂停检测，请稍后刷新。');
  const fallback=sample&&sample.id?`留空时使用：${[sample.title,sample.artist,sample.id].filter(Boolean).join(' · ')}`:'暂无样本，留空时仅检查登录状态。';
  return modal('手动检测 · '+name,`<p class="copy">检查登录状态，并查询 1 首歌曲的播放地址，不下载音频。为避免触发风控，请勿连续检测。</p>`+
   field('probeTrack','歌曲 ID（可选）','','autocomplete="off" aria-describedby="sampleHint"')+`<small id="sampleHint">${esc(fallback)}</small>`,'开始检测',v=>{
    const id=v.probeTrack.trim()||(sample&&sample.id);
    return postSource({action:'check',source,...(id?{id:String(id)}:{})});
   });
 }
 const options=Object.entries(sourceQuality[source]||{}).map(([k,label])=>`<option value="${esc(k)}" ${s.quality===k?'selected':''}>${esc(label)} · ${esc(k)}</option>`).join('');
 return modal('音源设置 · '+name,
  `<label class="brand-option"><input type="checkbox" class="checkbox" name="enabled" ${s.enabled===true?'checked':''}>启用音源</label>
   <label class="brand-option"><input type="checkbox" class="checkbox" name="cache" ${s.cache===true?'checked':''}>启用音频缓存</label>
   <label class="entry">音质<select class="select" name="quality" required>${(sourceQuality[source]||{})[s.quality]?'':'<option value="">请选择音质</option>'}${options}</select></label>`,
  '保存设置',v=>postSource({action:'configure',source,settings:{enabled:!!v.enabled,cache:!!v.cache,quality:v.quality}}));
}
function officeForm(){
 const limits=[['intervalSec','每台设备点歌间隔（秒）',3600],['maxPending','每台设备最多待播（首）',100],['cooldownMin','全员同曲冷却（分钟）',1440]];
 return `<form class="surface" id="officeForm"><h2>办公室点歌规则</h2><p class="copy">只限制点歌台，后台操作不受影响。每项填 0 表示不限。</p>`+
 limits.map(([key,label,max])=>field(key,label,data.office[key],`type="number" min="0" max="${max}" step="1" required inputmode="numeric"`)).join('')+
 '<small>同一浏览器视为一台设备。待播包含等待重试，不含当前播放。同曲按音源和歌曲编号识别。</small>'+submit('保存点歌规则')+'</form>';
}
function brandPage(){
 const config=data;
 const picture=(key,title,help)=>`<div class="brand-upload"><img id="preview-${key}" alt="${title}预览" src="/${key==='logo'?'logo.png':'cover.jpg'}?v=${config.version}"><div class="grow"><h3>${title}</h3><small>${help}</small><div class="toolrow"><label class="btn action quiet upload-label">选择图片<input type="file" class="file-input" id="pick-${key}" accept="image/png,image/jpeg" aria-label="上传${title}"></label><button type="button" class="btn action quiet" id="remove-${key}">恢复默认</button></div></div></div>`;
 const flags=[['favicon','浏览器标签页 · ICO / PNG'],['apple','iPhone 主屏幕 · 180 px'],['android','Android 桌面 · 192 / 512 px']];
 const themes=['保留各页原始默认主题','暮色声场','松绿唱片','琥珀磁带','绯霞沉浸','冰川玻璃','银色功放'];
  $('main').innerHTML=`<div class="between titlebar"><h1>品牌设置</h1>${button('全部恢复默认','resetBrand')}</div><form id="brandForm"><div class="split"><div class="stacked">${panel('<h2>站点信息</h2>'+field('siteName','系统名称',config.name,'required maxlength="24"')+field('welcome','点歌台欢迎语',config.welcome,'maxlength="80"')+`<label class="entry">默认主题<select name="theme">${themes.map((label,i)=>{const code=' abcdef'[i].trim();return `<option value="${code}" ${code===config.theme?'selected':''}>${label}</option>`}).join('')}</select></label><small>用户自己选过的主题会优先保留。</small>`)}${panel('<h2>默认专辑封面</h2>'+picture('cover','缺省封面','仅在歌曲没有封面时使用，居中裁成方形。'))}</div><div class="stacked">${panel('<h2>网站标识</h2>'+picture('logo','系统 Logo','PNG 或 JPG，每张最多 5 MB，建议 1024 × 1024；只保留最近上传的 3 个 Logo。')+'<h3>将 Logo 用作</h3>'+flags.map(([key,label])=>`<label class="brand-option"><input type="checkbox" name="${key}" ${config[key]?'checked':''}>${label}</label>`).join('')+'<small>取消勾选的设备使用内置图标。已添加的桌面快捷方式可能需要重新添加。</small>')}${panel('<div class="brand-demo"><img id="brandMark" alt="" src="/logo.png"><div><b id="previewName"></b><small id="previewWelcome"></small></div></div>'+submit('保存品牌设置'))}</div></div></form>`;
  const form=$('brandForm');form.changes={};form.version=config.version;
  const history=document.createElement('div');history.className='brand-presets';history.hidden=!(config.logos||[]).length;
  history.innerHTML=(config.logos||[]).map((item,i)=>`<button type="button" data-logo="${esc(item.id)}" aria-pressed="${config.logoId===item.id}"><img src="${esc(item.url)}" alt=""><span>最近上传 ${i+1}</span></button>`).join('');
  $('preview-logo').closest('.brand-upload').after(history);
  function markLogo(id){history.querySelectorAll('button').forEach(el=>el.setAttribute('aria-pressed',String(el.dataset.logo===id)));}
 form.oninput=()=>{$('previewName').textContent=$('siteName').value;$('previewWelcome').textContent=$('welcome').value};form.oninput();
 for(const key of ['logo','cover']){
   const pick=$('pick-'+key),img=$('preview-'+key);
   const show=src=>{img.src=src;if(key==='logo')$('brandMark').src=src};
    if(key==='logo')history.onclick=e=>{
      const target=e.target.closest('button[data-logo]');if(!target)return;
      pick.value='';form.changes.logo=target.dataset.logo;markLogo(form.changes.logo);show(target.querySelector('img').src);
    };
   pick.onchange=()=>{const f=pick.files[0];if(!f)return;
     if(!['image/png','image/jpeg'].includes(f.type)||f.size>5242880){pick.value='';notify('请选择 5 MB 以内的 PNG 或 JPG 图片');return}
     if(key==='logo')markLogo('');
     form.changes[key]=f;fileURL(f).then(url=>{if(form.isConnected&&form.changes[key]===f)show(url)}).catch(()=>notify('图片读取失败'));
   };
    $('remove-'+key).onclick=()=>{pick.value='';form.changes[key]=null;if(key==='logo')markLogo('');show(key==='logo'?'/default-logo.png':'/default-cover.jpg');};
 }
}
function fileURL(file){return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(Error('无法读取图片'));reader.readAsDataURL(file)})}
async function saveBrand(form,v){
 const patch={name:v.siteName,welcome:v.welcome,theme:v.theme,version:form.version};
 for(const key of ['apple','android','favicon'])patch[key]=v[key]==='on';
  for(const [key,file] of Object.entries(form.changes))patch[key]=file instanceof File?await fileURL(file):file;
 await api('admin/branding',patch);location.reload();
}
const source=t=>({netease:'网易云',qq:'QQ 音乐',local:'飞牛本地'})[t.source]||'未知来源';
function saved(t){return (data.playlist||[]).some(s=>s.source===t.source&&String(t.id)===String(s.id))}
function row(t,buttons='',detail='',idx=0){
 return `<div class="track">${idx?`<span class="index">${idx}</span>`:''}${cover(t)}<div class="grow"><b title="${esc(t.title)}">${esc(t.title||'未知歌曲')}</b><small>${esc(t.artist||'未知歌手')} · ${source(t)} ${t.duration?' · '+clock(t.duration):''}</small>${detail?`<small>${esc(detail)}</small>`:''}</div>${buttons?`<div class="toolrow">${buttons}</div>`:''}</div>`;
}
function songButton(kind,i,op){let t=kind==='songs'?library.songs[i]:data[kind][i];const exists=op==='save'&&saved(t);return button(exists?'已加入':op==='save'?'加入自动歌单':op==='add'?'点歌':'移除',`${op}:${kind}:${i}`,op==='add',exists?'disabled':'')}
function now(){
 const t=data.queue[0],p=data.player||{},duration=p.duration||t&&t.duration||0;
 if(!t)return panel('<h2>当前播放</h2>'+tip('当前没有播放歌曲。')+'<a class="btn action" href="/order" target="_blank" rel="noopener">打开点歌台</a>');
 const ctl=(k,label,cmd)=>`<button type="button" title="${label}" aria-label="${label}" data-command="${cmd}">${icon(k)}</button>`;
 return `<section class="surface now row">${cover(t,'hero-cover')}<div class="grow"><span class="pill">${t.auto?'自动播放':'用户点歌'} · ${!p.alive?'等待主播放端':p.playing?'播放中':'待播放 / 暂停'}</span><h2>${esc(t.title)}</h2><small>${esc(t.artist)} · ${source(t)}</small><progress aria-label="播放进度" max="${Number(duration)||1}" value="${Number(p.position)||0}"></progress><div class="between"><small>${clock(p.position)}</small><small>${clock(duration)}</small></div><div class="transport">${ctl('prev','上一首','prev')}${ctl(p.playing?'pause':'play',p.playing?'暂停':'继续播放',p.playing?'pause':'resume')}${ctl('next','下一首','next')}</div></div></section>`;
}
function pending(short){const songs=data.queue.slice(1,short?4:undefined),deferred=data.deferred||[];
 return panel(`<div class="between wrap"><h2>待播队列 · ${Math.max(0,data.queue.length-1)}</h2>${short?link('管理','queue'):data.queue.length?button('清空队列','clear'):''}</div>`+
 (songs.map((t,i)=>row(t,short?'':button('跳播','jump:'+(i+1))+(i?button('置顶','move:'+(i+1)):'')+button('移除','remove:'+(i+1)),t.auto?'自动播放':'',i+1)).join('')||tip(data.settings.enabled?'暂无点歌，空闲时从自动歌单选曲。':'暂无待播点歌。'))+
 (deferred.length?`<h3>等待重试 · ${deferred.length}</h3>`+deferred.map(t=>row(t,'',t.retryAt?'重试时间 '+fmt(t.retryAt):'暂时无法播放')).join(''):''));}
function queuePage(){return `<div class="stacked">${now()}${pending(false)}</div>`}
function info(k,v){return `<div class="pair between wrap"><strong>${k}</strong><small>${esc(v)}</small></div>`}
function status(){const c=data.cache||{},p=data.player||{};return panel('<h2>服务状态</h2>'+info('播放终端',p.alive?(p.name||'在线'):'离线')+info('本地曲库',(data.localTotal||0)+' 首')+info('音频缓存',c.limit?`${c.files} 首 · ${size(c.bytes)} / ${size(c.limit)}`:'关闭')+`<div class="toolrow end">${button('生成配对码','pair',true)}${owner()?link('服务设置','settings'):''}</div>`)}
function rules(){return panel(`<div class="between wrap"><h2>自动歌单 · ${data.playlist.length} 首</h2><span class="pill">${data.settings.enabled?'已启用':'已关闭'}</span></div><p class="copy">没有可播点歌时，从歌单中随机选曲。收到点歌后，${data.settings.immediate?'立即切换至点歌。':'当前自动歌曲播完再切换。'}</p><div class="toolrow end">${page!=='playlist'?link('管理歌单','playlist'):button('重新洗牌','shuffle')}${owner()?button(data.settings.enabled?'关闭自动播放':'开启自动播放','toggle'):''}</div>`)}
function overview(){const counts=[Math.max(0,data.queue.length-1),data.localTotal||0,data.history.length,data.playlist.length];return `<div class="metrics">${['queue','library','history','playlist'].map((k,i)=>`<a href="/admin/${k}" class="surface"><span><small>${i?sections[k][0]:'待播歌曲'}</small><b>${counts[i]}</b></span>${icon(sections[k][1],24)}</a>`).join('')}</div><div class="split"><div class="stacked">${now()}${pending(true)}</div><div class="stacked">${rules()}${status()}</div></div>`}
function paged(array,fn){
 const count=Math.ceil(array.length/15);offset=Math.min(offset,Math.max(0,count-1));const start=offset*15;
 return array.slice(start,start+15).map((t,i)=>fn(t,start+i)).join('')+(count>1?`<div class="pages">${button('上一页','before',false,offset?'':'disabled')}<small>${offset+1} / ${count}</small>${button('下一页','after',false,offset<count-1?'':'disabled')}</div>`:'');
}
function historyPage(){const list=data.history.filter(t=>filter==='全部'||!!t.auto===(filter==='自动播放'));
 const reasons={playing:'播放中',ended:'播完',skipped:'跳过',previous:'返回上一首',interrupted:'被打断',failed:'加载失败',cleared:'清空',removed:'移除'};
 return panel(`<div class="between wrap"><h2>最近 ${list.length} 条 · 最多 100 条</h2><div class="toolrow">${['全部','用户点歌','自动播放'].map(x=>button(x,'filter:'+x,filter===x,`aria-pressed="${filter===x}"`)).join('')}</div></div>`+(paged(list,t=>{const i=data.history.indexOf(t);return row(t,(owner()?archiveButton(t,'history',i):'')+songButton('history',i,'save')+songButton('history',i,'add'),`${fmt(t.at)} · ${t.auto?'自动播放':'用户点歌'} · ${reasons[t.reason]||'已播放'}`)})||tip('暂无播放记录。'))) }
function playlist(){const bag=(data.bag||[]).filter(Boolean);return `<div class="stacked">${rules()}${panel(`<div class="between wrap"><h2>自动播放歌曲</h2>${link('从播放记录添加','history')}</div>`+(paged(data.playlist,(t,i)=>row(t,songButton('playlist',i,'add')+songButton('playlist',i,'drop'),'',i+1))||tip('自动歌单为空，请从播放记录或本地曲库添加。')))}${bag.length?panel(`<h2>本轮候选顺序 · ${bag.length} 首</h2><p class="copy">${esc(bag.slice(0,8).map(t=>t.title).join(' → '))}${bag.length>8?' …':''}</p>`):''}</div>`}
function settings(){return `<div class="split"><form class="surface" id="settingsForm"><h2>播放规则</h2><label class="entry">没有可播点歌时<select name="enabled"><option value="1">自动随机播放</option><option value="0" ${!data.settings.enabled?'selected':''}>待机</option></select></label><label class="entry">自动播放时收到新点歌<select name="immediate"><option value="0">当前歌曲播完再切换</option><option value="1" ${data.settings.immediate?'selected':''}>立即切到点歌</option></select></label>${submit('保存播放规则')}</form><div class="stacked">${status()}${panel('<h2>设备与音源</h2><p class="copy">撤销全部配对后，播放设备需要重新配对。</p><div class="toolrow end">'+button('撤销全部配对','revoke')+'<a class="btn action" href="/login">音源登录</a></div>')}</div></div>`}
function libPage(){return `<div class="stacked">${panel(`<div class="between wrap"><div class="grow"><small>只读曲库目录</small><h3>/music/${esc(library.folder)}</h3></div><div class="toolrow">${owner()?button('修改目录','folder',false,library.scanning?'disabled':''):''}${button(library.scanning?'扫描中…':'扫描曲库','scan',true,library.scanning?'disabled':'')}</div></div><p class="copy">扫描文件标签和内嵌封面，刮削后请核对候选结果。只更新曲库信息，不修改原始音乐文件。</p>${library.error?`<p class="error">${esc(library.error)}</p>`:''}`)}${panel(`<h2>本地音乐 · ${library.total} 首</h2><form class="row search" id="search"><input class="input" aria-label="搜索本地曲库" name="query" type="search" placeholder="歌名、歌手或专辑" value="${esc(query)}"><button type="submit" class="btn action">搜索</button></form>`+(paged(library.songs,(t,i)=>row(t,button('刮削','scrape:'+i)+button('编辑','edit:'+i)+songButton('songs',i,'save')+songButton('songs',i,'add'),[t.album,t.filename].filter(Boolean).join(' / ')))||tip(query?'没有匹配结果，请换一个关键词。':'暂无本地歌曲，点击扫描曲库开始。')))}</div>`}
function userPage(){return `<div class="stacked">${panel(`<h2>管理员 · ${users.length} 位</h2>`+users.map((u,i)=>`<div class="between wrap pair" data-user="${esc(u.account)}"><div class="person"><span class="portrait">${esc(u.account[0].toUpperCase())}</span><div class="grow"><b>${esc(u.account)} ${me.id===u.id?'· 本人':''}</b><small>${role(u)} · ${u.active?'已启用':'已停用'}</small><small>上次登录：${fmt(u.lastLogin)}</small></div></div><div class="toolrow">${me.id===u.id?link('修改我的密码','profile'):button('角色','role:'+i)+button('重置密码','password:'+i)+button(u.active?'停用':'启用','state:'+i)}</div></div>`).join(''))}<div class="hint">超级管理员可以管理账号、音源和服务设置。普通管理员负责播放、曲库和歌单。不能停用或降级自己的账号。</div></div>`}
function profile(){return `<form class="surface narrow" id="profileForm"><h2>${esc(me.account)} · ${role(me)}</h2><p class="copy">修改后，其他浏览器上的登录会话将失效。</p>${pwd('oldPassword','当前密码',true)}${credentials()}${submit('保存新密码')}</form>`}

// Download requests refer to catalog songs only. Permanent sources are supplied
// separately by an owner; never copy playback URLs, cookies or temporary media.
const dlLabels={tasks:'下载任务',requests:'申请审核',popular:'热门排行',links:'本地关联',sources:'授权来源',settings:'归档设置'};
const jobStates={queued:'排队中',running:'下载中',paused:'已暂停',done:'已完成',failed:'失败',cancelled:'已取消'};
const requestStates={pending:'待审核',approved:'已批准',rejected:'已拒绝'};
const commandLabels={pause:'暂停',resume:'继续',cancel:'取消',retry:'重试',priority:'优先下载'};
const archiveAction=(action,body)=>api('admin/archive',{action,...body});
function matchSong(x,t){return x.song&&x.song.source===t.source&&String(x.song.id)===String(t.id)}
function archiveButton(t,kind,i){
 if(t.source==='local')return '<span class="pill">本地音乐</span>';
 const linked=(archive.links||[]).some(x=>matchSong(x,t));
 const job=(archive.jobs||[]).find(x=>matchSong(x,t)&&x.status!=='cancelled');
 const pending=(archive.requests||[]).filter(x=>matchSong(x,t)&&x.status==='pending').length;
 const label=linked?'已关联':job?jobStates[job.status]:pending?'待审核':'';
 if(label)return `<button type="button" data-command="dlTab:${pending?'requests':'tasks'}" class="pill">${esc(label)}</button>`;
 return button('申请保存',`dlRequest:${kind}:${i}`);
}
function decimalBytes(value){
 if(value==null||!Number.isFinite(Number(value)))return '未知';
 const n=Math.max(0,Number(value));
 if(n>=1e9)return (n/1e9).toFixed(2)+' GB';
 if(n>=1e6)return (n/1e6).toFixed(1)+' MB';
 if(n>=1000)return (n/1000).toFixed(1)+' KB';
 return n+' B';
}
function downloadsPage(){
 const {settings:s,usage:u,requests,jobs}=archive;
 const pending=requests.filter(x=>x.status==='pending').length,running=jobs.filter(x=>x.status==='running').length;
 const quota=Number(s.quotaGB)*1e9,usage=Math.min(100,Math.max(0,100*(Number(u.usedBytes)||0)/quota));
 const numbers=[['已归档',decimalBytes(u.usedBytes)],['磁盘剩余',decimalBytes(u.freeBytes)],['正在下载',running+' / '+s.concurrency],['待审核',pending+' 首']];
 const stats=`<div class="dlStats">${numbers.map(([label,value])=>`<div><small>${label}</small><b>${esc(value)}</b></div>`).join('')}</div>`;
 const path=String(archive.root||'').replace(/\/$/,'')+(s.folder?'/'+s.folder:'');
 const heading=panel(`${stats}<div class="between wrap"><small>归档限额 ${esc(s.quotaGB)} GB · 磁盘预留 ${esc(s.reserveGB)} GB</small><span class="pill">${s.auto?'自动策略已启用':'仅手动申请'}</span></div><progress class="dlProgress" max="100" aria-label="已用归档空间" value="${usage}"></progress><small>归档目录：${esc(path)}</small>${u.available===false?'<p class="error">存储不可用，请检查目录挂载、写入权限和剩余容量。</p>':''}`);
 const nav=`<div class="toolrow dlTabs" aria-label="下载中心导航">${Object.keys(dlLabels).map(k=>button(dlLabels[k]+(k==='requests'&&pending?' '+pending:''),'dlTab:'+k,dlTab===k,`aria-pressed="${dlTab===k}"`)).join('')}</div>`;
 return `<div class="stacked">${heading}${nav}${dlTab==='settings'?archiveSettings():archiveList()}</div>`;
}
function archiveSettings(){
 const s=archive.settings;
 const hosts=archive.allowedHosts||[];
 const hostButtons=hosts.map((host,i)=>`<div class="between wrap hostCheck"><span>${esc(host)}</span>${button('检测连接','dlCheckHost:'+i,false,`aria-label="检测 ${esc(host)} 的连接"`)}</div>`).join('');
 const num=(k,n,min,max)=>field(k,n,s[k],`type="number" min="${min}" max="${max}" step="1" required inputmode="numeric"`);
 const toggle=(k,text)=>`<label class="brand-option"><input name="${k}" type="checkbox" ${s[k]?'checked':''}>${text}</label>`;
 return `<form id="archiveForm" class="stacked"><div class="split"><div class="stacked">`+
 panel('<h2>保存位置与空间</h2>'+info('飞牛目录',archive.hostDir||'未提供宿主路径，请核对挂载')+info('服务内目录',archive.root)+'<small>飞牛目录由部署时的 ARCHIVE_DIR 决定。这里仅填写子目录，不要填完整路径。</small>'+field('folder','归档子目录 · 留空使用根目录',s.folder,'placeholder="例如：办公室音乐"')+button('检测已保存目录的读写权限','dlCheckStorage')+'<p class="checkResult" role="status" id="storageResult"></p>'+`<div class="dlFields">${num('quotaGB','归档上限（GB）',1,1000)}${num('reserveGB','磁盘预留（GB）',0,1000)}</div>`+toggle('preferLocal','优先播放已关联的本地版本'))+
 panel('<h2>下载限制</h2><div class="dlFields">'+num('concurrency','并行任务（1–3）',1,3)+num('retries','重试次数（0–5）',0,5)+num('speedMB','限速（MB/s）',1,100)+'</div>')+
 '</div><div class="stacked">'+panel('<h2>自动归档策略</h2>'+toggle('auto','启用自动申请')+toggle('onPlaylist','加入自动歌单时申请')+num('seconds','累计播放秒数 · 0 关闭',0,3600)+num('plays','播放次数 · 0 关闭',0,1000)+'<p>触发策略后先进入待审核。仅已配置授权来源的歌曲可自动创建下载任务。</p>')+
  panel('<h2>来源白名单</h2>'+info('当前来源',archive.hostsOverride?'后台设置':'部署配置 ARCHIVE_HOSTS')+
    field('hosts','授权音频域名',hosts.join(','),'autocomplete="off" spellcheck="false" placeholder="music.example.com" aria-describedby="hostHelp hostResult"')+
    '<small id="hostHelp">只填域名，多个用英文逗号隔开。清空并保存可关闭下载。保存后才能检测，连接成功不代表有保存授权。</small>'+
    (archive.hostsOverride?button('恢复部署白名单','dlResetHosts'):'')+hostButtons+'<p class="checkResult" role="status" id="hostResult"></p>')+
 '</div></div>'+submit('保存归档设置')+'</form>';
}
async function saveArchive(f){
  const settings={folder:f.folder.trim()};
  if(f.hosts.trim()!==archive.allowedHosts.join(','))settings.hosts=f.hosts.trim();
 for(const key of ['auto','onPlaylist','preferLocal'])settings[key]=f[key]==='on';
 for(const key of ['quotaGB','reserveGB','concurrency','retries','speedMB','seconds','plays'])settings[key]=Number(f[key]);
  try{await archiveAction('settings',{settings});}
  catch(e){if('hosts' in settings&&/域名|白名单/.test(e.message)){$('hostResult').textContent=e.message;$('hosts').focus();}throw e;}
  await update();notify('归档设置已更新');
}
function archiveList(){
 const name=dlTab==='tasks'?'jobs':dlTab,entries=archive[name]||[];
 const states=name==='jobs'?jobStates:name==='requests'?requestStates:null;
 const search=`<form class="row search dlSearch" id="archiveSearch"><input type="search" class="input" name="term" value="${esc(dlQuery)}" aria-label="搜索歌曲" placeholder="搜索歌名、歌手">${states?`<select name="status" aria-label="按状态筛选"><option value="all">全部状态</option>${Object.keys(states).map(k=>`<option value="${k}" ${k===dlStatus?'selected':''}>${states[k]}</option>`).join('')}</select>`:'<input type="hidden" name="status" value="all">'}<button class="btn action" type="submit">筛选</button></form>`;
 const list=entries.map((entry,i)=>({entry,i})).filter(({entry:x})=>(dlStatus==='all'||x.status===dlStatus)&&[x.song.title,x.song.artist,x.path,x.host,x.local&&x.local.filename].join(' ').toLowerCase().includes(dlQuery.toLowerCase()));
 const help={jobs:'审核通过后创建任务，正在传输的进度会自动更新。',requests:'先核对版本，已有文件可直接关联本地曲目，不必重复下载。',popular:'按累计播放次数排序。可提交保存申请、绑定本地版本或预先配置授权来源。',links:'解除关联不会删除本地音乐文件。',sources:'预授权仅适用于指定歌曲。删除来源后，新申请需重新审核。'};
  const rows=paged(list,({entry:x,i})=>archiveRow(name,x,i));
  const bulk=name==='jobs'&&rows.includes('data-job-id=')?`<div class="toolrow batch"><label class="brand-option"><input type="checkbox" class="checkbox" id="selectJobs">选择本页</label>${button('重试所选','dlBatch:retry')}${button('取消所选','dlBatch:cancel')}</div>`:'';
  return panel(`<div class="between wrap"><h2>${dlLabels[dlTab]} · ${list.length}</h2>${name==='popular'?link('播放记录','history'):''}</div><p class="copy">${help[name]}</p>${search}${bulk}`+
  (rows||tip(dlQuery||dlStatus!=='all'?'没有匹配项目，请调整筛选条件。':({jobs:'暂无任务，可从申请审核中批准下载。',requests:'暂无申请，可以从热门排行或播放记录添加。',popular:'暂无播放统计。',links:'尚未关联本地曲目。',sources:'尚未配置授权来源，可在热门排行中添加。'})[name])));
}
function archiveRow(name,x,i){
 const t=x.song,k=name+':'+i,linked=(archive.links||[]).some(v=>matchSong(v,t));
 const bind=button(linked?'更换关联':'关联本地','dlLink:'+k);
 if(name==='jobs'){
  const commands={queued:['priority','pause','cancel'],running:['pause','cancel'],paused:['resume','cancel'],failed:['retry'],done:[],cancelled:['retry']};
  const pct=x.total?Math.min(100,Math.round(x.bytes*100/x.total)):null;
  const speed=x.status==='running'&&x.speedBps>0?' · '+decimalBytes(x.speedBps)+'/s'+(Number.isFinite(x.etaSec)?' · 预计剩余 '+clock(Math.ceil(x.etaSec)):''):'';
  const label=(jobStates[x.status]||'未知')+' · '+decimalBytes(x.bytes)+(pct===null?'':` / ${decimalBytes(x.total)} · ${pct}%`)+speed;
  const pick=x.status==='done'?'':`<label class="brand-option"><input type="checkbox" class="checkbox" data-job-id="${esc(x.id)}" aria-label="选择任务 ${esc(t.title)}">选择</label>`;
  return `<div class="dlJob">${row(t,pick+(commands[x.status]||[]).map(c=>button(commandLabels[c],`dlControl:${c}:${i}`)).join(''),label)}${x.status==='running'?`<progress class="dlProgress" max="100" aria-label="下载进度" ${pct===null?'':`value="${pct}"`}></progress>`:''}${x.error?`<p class="error">${esc(x.error)}</p>`:''}${x.path?`<small>${esc(x.path)}</small>`:''}</div>`;
 }
 if(name==='requests'){
  const reason=x.reason==='manual'?'手动申请':x.reason==='history'?'播放记录':x.reason.startsWith('本次实播')||x.reason.startsWith('累计 ')?'自动策略：'+x.reason:x.reason||'手动申请';
  const grant=(archive.sources||[]).some(v=>matchSong(v,t));
  return row(t,x.status==='pending'?bind+button('拒绝','dlReject:'+k)+button(grant?'审核下载':'授权并下载','dlApprove:'+k,true):x.status==='approved'&&grant&&!(archive.jobs||[]).some(j=>matchSong(j.song,t)&&!['failed','cancelled'].includes(j.status))?button('重新下载','dlApprove:'+k):'',`${requestStates[x.status]||''}${grant?' · 已配置来源':''} · ${reason} · ${fmt(x.at)}`);
 }
 if(name==='popular')return row(t,t.source==='local'?'<span class="pill">本地音乐</span>':archiveButton(t,name,i)+bind+button('预授权','dlSource:'+k),`播放 ${x.plays} 次`,i+1);
 if(name==='links')return row(t,bind+button('解除关联','dlUnlink:'+k),`本地文件：${x.local&&(x.local.filename||x.local.title)||'文件未找到'}`);
 return row(t,button('更新授权','dlSource:'+k)+button('删除来源','dlForget:'+k),x.host);
}
function bindLocal(song){
 let version=0;
 modal('关联本地曲目',`<p>${esc(song.title)} · ${esc(song.artist)}。请核对时长和版本，关联不会复制文件。</p>`+field('localQuery','搜索本地曲库',song.title,'type="search"')+'<div id="localMatches" aria-live="polite"></div>','确认关联',async f=>{
  if(!f.localId)throw Error('请选择对应的本地歌曲。');
  await archiveAction('link',{song,localId:f.localId});
 });
 const search=$('localQuery'),matches=$('localMatches');let timer;
 async function load(token){
  try{
   const res=await api('admin/library?q='+encodeURIComponent(search.value.trim()));
   if(token!==version||!matches.isConnected)return;
   matches.innerHTML=res.songs.slice(0,40).map(t=>`<label class="candidate"><input type="radio" name="localId" value="${esc(t.id)}" required>${cover(t)}<div class="grow"><b>${esc(t.title)}</b><small>${esc(t.artist)} · ${clock(t.duration)}</small><small>${esc(t.filename)}</small></div></label>`).join('')||tip('没有匹配的本地音乐，请修改关键词或先扫描曲库。');
   if(res.songs.length>40)matches.insertAdjacentHTML('beforeend','<small>仅显示前 40 项，请输入更精确的关键词。</small>');
  }catch(e){if(token===version)matches.textContent=e.message}
 }
 search.oninput=()=>{clearTimeout(timer);matches.textContent='正在搜索…';const n=++version;timer=setTimeout(()=>load(n),260)};
 search.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();clearTimeout(timer);load(++version)}};
 load(++version);
}
function authorize(song,approve){
 const hosts=archive.allowedHosts||[];
 const optional=song.source==='netease';
  if(!hosts.length)return modal('尚未配置来源白名单','<p>请先到「归档设置」填写授权音频域名并保存。已有文件可改用「关联本地」。</p>'+button('前往归档设置','dlSetup'));
 const body=`<p>${esc(song.title)} · ${esc(song.artist)}</p><p class="copy">允许的域名：${esc(hosts.join('、'))}</p>`+
 field('url','已授权的 HTTPS 音频文件地址'+(optional?'（可选）':''),'',`type="url" autocomplete="off" autocapitalize="none" spellcheck="false" ${optional?'':'required'} placeholder="https://…"`)+
 (optional?'<small>留空时使用网易云下载接口，仍须有长期保存授权且下载 CDN 在白名单内，不接受试听片段。</small>':'')+
 `<small>${approve?'批准后将创建下载任务。':'此来源将被保存，后续自动触发时可直接下载。'}不要填写临时播放地址或会员凭证。</small><label class="brand-option"><input name="confirmed" type="checkbox" required>我确认有权永久保存该音频文件</label>`;
 modal(approve?'审核下载':'配置预授权来源',body,approve?'批准下载':'保存授权',async f=>{
  if(!optional||f.url.trim()){
   let url;try{url=new URL(f.url.trim())}catch(e){throw Error('请填写有效的 HTTPS 文件地址。')}
   if(url.protocol!=='https:'||url.username||url.password)throw Error('仅接受不包含用户名或密码的 HTTPS 地址。');
  }
  if(f.confirmed!=='on')throw Error('请确认保存权限。');
  await archiveAction(approve?'approve':'source',{song,url:f.url.trim(),confirmed:true});
 });
}
async function downloadCommand(op,key,num){
 if(op==='dlBatch'){
   const selected=new Set(Array.from(document.querySelectorAll('[data-job-id]:checked'),el=>el.dataset.jobId));
   const retry=key==='retry',states=retry?['failed','cancelled']:['queued','running','paused'];
   const jobs=archive.jobs.filter(j=>selected.has(String(j.id))&&states.includes(j.status));
   if(!jobs.length)return notify(retry?'请先选择失败或已取消的任务':'请先选择排队中、下载中或已暂停的任务');
   const label=retry?'重试':'取消';
   return modal(`确认${label} ${jobs.length} 项任务？`,`<p>已选 ${selected.size} 项，将跳过 ${selected.size-jobs.length} 项状态不符的任务。不会删除已有音乐。</p><ul>${jobs.map(j=>`<li>${esc(j.song.title)}</li>`).join('')}</ul>`,'确认'+label,async()=>{
     let failed=0;
     for(const job of jobs){try{await archiveAction('control',{id:job.id,command:key});}catch{failed++;}}
     return `已${label} ${jobs.length-failed} 项，失败 ${failed} 项`;
   });
 }
 if(op==='dlSetup'){close();await downloadCommand('dlTab','settings');$('hosts').focus();return;}
 if(op==='dlResetHosts')return modal('恢复部署白名单？','<p>将改用服务启动时的 ARCHIVE_HOSTS。未保存的表单修改会丢失。</p>','恢复',()=>archiveAction('settings',{settings:{hosts:null}}));
 if(op==='dlCheckHost'||op==='dlCheckStorage'){
   const testHost=op==='dlCheckHost',host=testHost?archive.allowedHosts[key]:undefined;
   const result=$(testHost?'hostResult':'storageResult');
   result.textContent='正在检测…';
   try{const r=await archiveAction(testHost?'checkHost':'checkStorage',{host});result.textContent=(host?host+'：':'')+r.message;}
   catch(e){result.textContent=(host?host+'：':'')+e.message;}
   return;
 }
 if(op==='dlTab'){
  if(!Object.prototype.hasOwnProperty.call(dlLabels,key))return;
  if(page!=='downloads')return navigate('downloads').then(()=>{dlTab=key;render()});
  dlTab=key;offset=0;dlStatus='all';dlQuery='';return render();
 }
 if(op==='dlControl'){
  const job=archive.jobs[num];const control=()=>archiveAction('control',{id:job.id,command:key});
  if(key==='cancel')return modal('取消下载？',`<p>${esc(job.song.title)} 的下载任务将停止。</p>`,'确认取消',control);
  await control();await update();return notify('任务状态已更新');
 }
 const song=key==='history'?data.history[num]:archive[key][num].song;
 if(op==='dlLink')return bindLocal(song);
 if(op==='dlApprove'||op==='dlSource')return authorize(song,op==='dlApprove');
 if(op==='dlRequest'){
   await archiveAction('request',{song});await update();return notify('已提交至下载中心');
 }
 const options={dlUnlink:['解除本地关联','unlink','不会删除本地文件。'],dlReject:['拒绝申请','reject','不会创建下载任务。'],dlForget:['删除授权来源','forget','新申请将不再使用此来源。']};
 const [label,action,desc]=options[op];
 modal(label+'？',`<p>${esc(song.title)} · ${desc}</p>`,'确认',()=>archiveAction(action,{song}));
}

function close(){
 if($('overlay').hidden)return;
 $('overlay').hidden=true;$('modal').innerHTML='';document.body.style.overflow='';submitModal=null;
 if(prior&&prior.isConnected)prior.focus();
}
function modal(title,body,label,handler){
 if($('overlay').hidden)prior=document.activeElement;
 submitModal=handler;
 $('modal').innerHTML=`<div class="between"><h2 id="modalTitle">${esc(title)}</h2><button type="button" class="close" data-command="close" aria-label="关闭">${icon('close')}</button></div><form id="modalForm">${body}<p class="error" role="alert"></p><div class="toolrow end">${button(handler?'取消':'关闭','close')}${handler?`<button class="btn action" type="submit">${label}</button>`:''}</div></form>`;
 $('overlay').hidden=false;document.body.style.overflow='hidden';$('modal').scrollTop=0;
 ($('modalForm').querySelector('input,select,button')||$('modal').querySelector('button')).focus();
}
function userModal(op,u){
 const fresh=op==='newUser',change=op==='role',st=op==='state';
 const title=fresh?'新增管理员':change?'调整角色':st?(u.active?'停用管理员':'启用管理员'):'重置密码';
 const roles=`<label class="entry">管理权限<select name="role"><option value="admin">普通管理员</option><option value="owner" ${u&&u.role==='owner'?'selected':''}>超级管理员</option></select></label>`;
 const body=(fresh?account():`<p>账号：${esc(u.account)}</p>`)+(fresh||change?roles:'')+(change?'':st?`<p>${u.active?'停用后，该管理员将不能登录。':'启用后，该管理员可以重新登录。'}</p>`:credentials());
 modal(title,body,fresh?'创建管理员':'确认',async fields=>{
   const values=fresh?{account:fields.account.trim(),password:fields.password,role:fields.role}:change?{role:fields.role}:st?{active:!u.active}:{password:fields.password};
   await api('admin/users'+(fresh?'':'/'+encodeURIComponent(u.id)),values,fresh?'POST':'PATCH');
 });
}
function editSong(t,list){
 const candidates=list&&list.length?list.map((c,i)=>`<label class="candidate"><input type="radio" name="candidate" value="${i}">${cover(c)}<div class="grow"><b>${esc(c.title)}</b><small>${esc([c.artist,c.album,source(c)].filter(Boolean).join(' · '))}</small></div></label>`).join(''):'';
 const body=`<p>${esc(t.filename||t.title)}</p>`+(list?candidates?'<p>请核对版本，选择候选项可填入信息并采用该封面。</p>'+candidates:'<p>暂无候选歌曲，可手动编辑。</p>':'')+field('title','歌曲名称',t.title,'required maxlength="200"')+field('artist','歌手',t.artist,'maxlength="200"')+field('album','专辑',t.album,'maxlength="200"');
 modal(list?'刮削预览':'编辑歌曲',body,'保存信息',async f=>{
  const patch={title:f.title.trim(),artist:f.artist.trim(),album:f.album.trim()};
  if(!patch.title)throw Error('请填写歌曲名称。');
  if(f.candidate!==undefined&&list[f.candidate].cover)patch.cover=list[f.candidate].cover;
  await api('admin/library/'+encodeURIComponent(t.id),patch,'PATCH');
 });
 $('modalForm').onchange=e=>{if(e.target.name==='candidate'){const c=list[e.target.value];['title','artist','album'].forEach(k=>$(k).value=c[k]||'')}};
}
async function execute(cmd){
 const [op,key,num]=cmd.split(':');
 if(page==='sources'&&owner()&&['sourceConfig','sourceCheck'].includes(op))return sourceDialog(op,data.sources[key]);
 if(op.startsWith('dl')&&owner())return downloadCommand(op,key,num);
 if(op==='init')return init();
 if(op==='close')return close();
 if(op==='refresh')return update();
 if(op==='resetBrand')return modal('恢复全部品牌设置？','<p>系统名称、欢迎语、默认主题、Logo 和默认封面将恢复为内置设置，不影响歌曲或账号。</p>','确认恢复',async()=>{await api('admin/branding',{reset:true,version:data.version});location.reload()});
 if(op==='logout'){await api('auth/logout',{});auth(false);return}
 if(['newUser','role','password','state'].includes(op))return userModal(op,users[key]);
 if(op==='before'||op==='after'){offset+=op==='after'?1:-1;window.scrollTo(0,0);return render()}
 if(op==='filter'){filter=key;offset=0;return render()}
 if(op==='folder')return modal('修改扫描目录','<p>只读挂载目录 /music 下的相对子目录。留空表示根目录，修改后立即重新扫描。</p>'+field('folder','相对子目录',library.folder), '保存并扫描',f=>api('admin/library/scan',{folder:f.folder.trim()}));
 if(op==='edit')return editSong(library.songs[key]);
 if(op==='scrape'){
   const song=library.songs[key];const res=await api('admin/library/scrape',{id:song.id});
   if(page==='library')editSong(song,res.candidates||[]);return;
 }
 if(op==='pair'){
  const pair=await action('pair');
  return modal('播放器配对',`<p>在需要授权的设备上打开 /play，输入下方配对码。请勿转发给无关人员。</p><strong class="code">${esc(pair.code)}</strong><p>5 分钟内有效</p>`);
 }
 if(op==='revoke')return modal('撤销全部配对？','<p>已授权的播放器将需要重新配对，正在播放的音乐可能中断。</p>','确认撤销',()=>action('revoke'));
 if(op==='clear')return modal('清空点歌队列？','<p>此操作会影响当前播放，且无法撤销，不会删除自动歌单。</p>','确认清空',()=>action('clear'));
 if(op==='drop'){
  const song=data.playlist[num];return modal('移出自动歌单？',`<p>从自动歌单中移除《${esc(song.title)}》，不会删除原始音乐文件。</p>`,'移除',()=>action('drop',{song}));
 }
 if(op==='save'||op==='add')await action(op,{song:(key==='songs'?library.songs:data[key])[num]});
 else if(op==='scan')await api('admin/library/scan',{});
 else if(op==='toggle')await action('configure',{enabled:!data.settings.enabled,immediate:data.settings.immediate});
 else if(['jump','move','remove'].includes(op))await action(op,{index:Number(key),uid:data.queue[key].uid});
 else if(op==='next')await action(op,{expectUid:data.queue[0].uid});
 else if(['pause','resume','prev','shuffle'].includes(op))await action(op);
 else return;
 notify(({save:'已加入自动歌单',add:'已点歌',scan:'已提交扫描任务',shuffle:'已重新洗牌'})[op]||'操作已提交');await update();
}
async function run(el,fn,form){
 if(busy)return;busy=true;const orig=el&&el.innerHTML;
 if(el){el.disabled=true;el.setAttribute('aria-busy','true')}
 const spinner=setTimeout(()=>{if(el&&el.isConnected&&el.textContent.trim())el.textContent='处理中…'},400);
 const error=form&&form.querySelector('.error');if(error)error.textContent='';
 try{await fn()}catch(e){if(error&&error.isConnected)error.textContent=e.message;else notify(e.message)}
 finally{clearTimeout(spinner);if(el&&el.isConnected){el.disabled=false;el.removeAttribute('aria-busy');if(el.innerHTML!==orig)el.innerHTML=orig}busy=false}
}
document.addEventListener('submit',e=>{
 e.preventDefault();const form=e.target,values={};new FormData(form).forEach((v,k)=>values[k]=v);
 run(form.querySelector('[type=submit]'),async()=>{
    if(page==='sources'&&owner()&&form.dataset.sourceAction){
     const payload=form.dataset.sourceAction==='match'?{action:'match',enabled:!data.autoMatch}:{action:'storage'};
     const message=await postSource(payload);
     if(form.isConnected){notify(message);await update()}
     return;
    }
    if(values.confirm!==undefined&&values.confirm!==values.password)throw Error('两次输入的密码不一致。');
    if(form.id==='brandForm')return saveBrand(form,values);
    if(form.id==='archiveForm')return saveArchive(values);
    if(form.id==='archiveSearch'){dlQuery=values.term.trim();dlStatus=values.status;offset=0;render();return}
   if(form.id==='authForm'){
     await api('auth/'+page,{account:values.account.trim(),password:values.password});
     return init();
   }
   if(form.id==='search'){query=values.query.trim();offset=0;return update()}
   if(form.id==='profileForm'){await api('auth/password',{oldPassword:values.oldPassword,password:values.password});form.reset()}
    else if(form.id==='officeForm')await action('office',{settings:{intervalSec:Number(values.intervalSec),maxPending:Number(values.maxPending),cooldownMin:Number(values.cooldownMin)}});
    else if(form.id==='settingsForm')await action('configure',{enabled:values.enabled==='1',immediate:values.immediate==='1'});
    else if(form.id==='modalForm'&&submitModal){const result=await submitModal(values);close();if(typeof result==='string'){notify(result);return update()}}
   else return;
   notify('修改已保存');await update();
 },form);
});
document.addEventListener('change',e=>{
 if(e.target.id==='selectJobs')document.querySelectorAll('[data-job-id]').forEach(el=>el.checked=e.target.checked);
 if(e.target.hasAttribute('data-job-id')){
   const all=$('selectJobs'),picked=document.querySelectorAll('[data-job-id]:checked').length;
   all.checked=picked===document.querySelectorAll('[data-job-id]').length;all.indeterminate=picked>0&&!all.checked;
 }
});
document.addEventListener('click',e=>{
 const a=e.target.closest('a[href^="/admin/"]');
 if(a&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&!e.altKey){e.preventDefault();if(!busy)navigate(a.pathname.slice(7));return}
 const button=e.target.closest('[data-command],#logout');
 if(button)run(button,()=>execute(button.id==='logout'?'logout':button.dataset.command));
 if(e.target===$('overlay')&&!busy)close();
});
document.addEventListener('keydown',e=>{
 if($('overlay').hidden)return;
 if(e.key==='Escape'&&!busy)close();
 if(e.key==='Tab'){
  const focus=$('modal').querySelectorAll('input:not(:disabled),select,button:not(:disabled)'),first=focus[0],last=focus[focus.length-1];
  if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus()}
  else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus()}
 }
});
window.addEventListener('popstate',()=>{if(me)navigate(location.pathname.split('/')[2],true);else auth(page==='setup')});
window.addEventListener('pageshow',e=>{if(e.persisted)init()});
setInterval(()=>{if(!busy&&!document.hidden&&me&&$('overlay').hidden&&(['overview','queue'].includes(page)||(page==='library'&&library.scanning)||(page==='downloads'&&['tasks','requests'].includes(dlTab))))update(true)},3500);
init();
})();
