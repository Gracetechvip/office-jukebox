(function () {
  'use strict';
  var root = document.documentElement;
  var page = location.pathname.split('/').pop().replace('.html','') || 'order';
  if(/^\/admin(\/|$)/.test(location.pathname))page='admin';
  var storageKey = 'jukebox.theme.' + page;
  var labels = ['暮色声场','松绿唱片','琥珀磁带','绯霞沉浸','冰川玻璃','银色功放'];
  var codes = 'abcdef';
  function read(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }
  function save(key,val) { try { localStorage.setItem(key,val); } catch (_) {} }
  function setTheme(code) {
    if (!/^[a-f]$/.test(code)) code = ({play:'f',order:'d',login:'a'})[page] || 'a';
    root.setAttribute('data-theme',code);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = getComputedStyle(root).getPropertyValue('--bg').trim();
  }
  var configured=document.querySelector('meta[name="jukebox-default"]');
  setTheme(read(storageKey)||(configured&&configured.content));
  root.setAttribute('data-motion',read('jukebox.motion') || (/OS 12_/.test(navigator.userAgent)?'off':'on'));
  var paths = {
    prev:'M5 4v16M19 5v14L8 12z',next:'M19 4v16M5 5v14l11-7z',pause:'M6 4h4v16H6zM14 4h4v16h-4z',play:'M6 3l14 9-14 9z',
    repeat:'M3 11V8q0-3 3-3h14l-3-3m3 3-3 3M21 13v3q0 3-3 3H4l3 3m-3-3 3-3',
    one:'M3 11V8q0-3 3-3h14l-3-3m3 3-3 3M21 13v3q0 3-3 3H4l3 3m-3-3 3-3M10 11l2-2v6',
    list:'M3 5h1m4 0h13M3 12h1m4 0h13M3 19h1m4 0h13',refresh:'M20 4v6h-6m6 0A8.5 8.5 0 1 0 20 16',close:'M6 6l12 12M6 18 18 6',check:'M4 12l5 5L20 6',eq:'M3 9v6M8 4v16M13 8v8M18 6v12M22 10v4',
    theme:'M3 5q0-2 2-2h5v7H3zM14 3h5q2 0 2 2v5h-7zM3 14h7v7H5q-2 0-2-2zM14 17.5a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0',
    arrow:'M9 5l7 7-7 7',plus:'M4 12h16M12 4v16',search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',back:'M20 12H4m7-7-7 7 7 7'
  };
  function icon(name,size) {
    var filled = /^(prev|next|pause|play)$/.test(name);
    size = Number(size)||22;
    return '<svg aria-hidden="true" focusable="false" width="'+size+'" height="'+size+'" viewBox="0 0 24 24" fill="'+(filled?'currentColor':'none')+'" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="'+(name==='pause'?1:2)+'"><path d="'+(paths[name]||'')+'"/></svg>';
  }
  window.Juke = {icon:icon};
  document.addEventListener('DOMContentLoaded',function(){
    var overlay=document.createElement('div'), prior, scroll;
    overlay.id='appearance'; overlay.hidden=true;
    overlay.innerHTML='<section role="dialog" aria-modal="true" aria-labelledby="appearance-title"><header><strong id="appearance-title">选择主题</strong><button type="button" class="btn btn-circle btn-ghost" aria-label="关闭主题面板">'+icon('close')+'</button></header><div class="looks">'+labels.map(function(name,i){
      return '<button type="button" class="look" data-theme="'+codes[i]+'"><span class="sample" aria-hidden="true"><i></i><b></b><em>'+icon('pause',14)+'</em></span><span class="look-name">'+name+'<span>'+icon('check',16)+'</span></span></button>';
    }).join('')+'</div><label class="efficiency"><span>轻量模式<small>减少动效和玻璃模糊，适合旧手机</small></span><input class="toggle" type="checkbox"></label><button type="button" class="action finish">完成</button></section>';
    document.body.appendChild(overlay);
    var choices=overlay.querySelectorAll('.look'), toggle=overlay.querySelector('input');
    function sync(){
      for(var i=0;i<choices.length;i++)choices[i].setAttribute('aria-pressed',String(codes[i]===root.dataset.theme));
      toggle.checked=root.dataset.motion==='off';
    }
    function close(){
      if(overlay.hidden)return;
      overlay.hidden=true; root.style.overflow=scroll;
      if(prior){prior.setAttribute('aria-expanded','false');prior.focus();}
    }
    function open(){
      prior=this;prior.setAttribute('aria-expanded','true');scroll=root.style.overflow;root.style.overflow='hidden';
      sync();overlay.hidden=false;overlay.querySelector('[aria-pressed="true"]').focus();
    }
    function notify(){document.dispatchEvent(new CustomEvent('themechange',{detail:{theme:root.dataset.theme,motion:root.dataset.motion}}));}
    Array.prototype.forEach.call(choices,function(btn){btn.onclick=function(){setTheme(btn.dataset.theme);save(storageKey,btn.dataset.theme);sync();notify();};});
    toggle.onchange=function(){root.dataset.motion=toggle.checked?'off':'on';save('jukebox.motion',root.dataset.motion);notify();};
    overlay.querySelector('header button').onclick=overlay.querySelector('.finish').onclick=close;
    overlay.onclick=function(e){if(e.target===overlay)close();};
    document.addEventListener('keydown',function(e){
      if(overlay.hidden)return;
      if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();close();}
      if(e.key==='Tab'){
        var first=overlay.querySelector('button'),last=overlay.querySelector('.finish');
        if(e.shiftKey && document.activeElement===first){last.focus();e.preventDefault();}
        else if(!e.shiftKey && document.activeElement===last){first.focus();e.preventDefault();}
      }
    },true);
    Array.prototype.forEach.call(document.querySelectorAll('[data-icon]'),function(el){if(!el.firstElementChild)el.innerHTML=icon(el.dataset.icon,el.dataset.size);});
    Array.prototype.forEach.call(document.querySelectorAll('[data-themes]'),function(el){
      el.innerHTML=icon('theme');el.title='切换主题';el.setAttribute('aria-haspopup','dialog');el.setAttribute('aria-expanded','false');el.onclick=open;
    });
  });
})();
