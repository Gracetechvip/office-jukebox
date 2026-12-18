'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID,createHash}=require('node:crypto');
const run=require('node:util').promisify(require('node:child_process').execFile);
const defaults={name:'声屿',welcome:'欢迎点歌，一起分享好音乐',theme:'',logo:'',logos:[],cover:'',favicon:true,apple:true,android:true};
const files={'/favicon.ico':'image/x-icon','/favicon-32.png':'image/png','/apple-touch-icon.png':'image/png','/icon-192.png':'image/png','/icon-512.png':'image/png','/logo.png':'image/png','/cover.jpg':'image/jpeg'};
const escape=s=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const bad=message=>{throw Object.assign(Error(message),{status:400})};
async function convert(dir,field,url){
  const m=typeof url==='string'&&/^data:image\/(png|jpeg);base64,/.exec(url);
  if(!m)bad('请选择 PNG 或 JPG 图片');
  const bytes=Buffer.from(url.slice(m[0].length),'base64');
  if(!bytes.length||bytes.length>5*1024*1024)bad('单张图片不能超过 5 MB');
  const png=m[1]==='png';
  if(png?bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a':bytes.readUInt8(0)!==255||bytes[1]!==216)bad('图片格式错误');
  const input=path.join(dir,png?'input.png':'input.jpg');
  await fs.promises.writeFile(input,bytes,{mode:0o600});
  const args=['-v','error','-protocol_whitelist','file','-f',png?'png_pipe':'jpeg_pipe','-i',input];
  const options={timeout:20000,windowsHide:true,maxBuffer:131072};
  try{
    const {stdout}=await run('ffprobe',['-show_entries','stream=width,height','-of','json',...args],options);
    const {width,height}=JSON.parse(stdout).streams[0];
    if(!width||!height||width*height>16777216)bad('图片像素过大，建议使用 1024 × 1024 图片');
    const targets=field==='cover'?{'cover.jpg':900}:{'logo.png':512,'favicon-32.png':32,'apple-touch-icon.png':180,'icon-192.png':192,'icon-512.png':512,'favicon.ico':32};
    const output=[];
    for(const [name,s] of Object.entries(targets)){
      const filter=field==='cover'?`scale=${s}:${s}:force_original_aspect_ratio=increase,crop=${s}:${s}`:`scale=${s}:${s}:force_original_aspect_ratio=decrease,format=rgba,pad=${s}:${s}:(ow-iw)/2:(oh-ih)/2:color=0x12122300`;
      output.push('-map','0:v:0','-frames:v','1','-filter:v',filter,'-threads','1');
      if(name.endsWith('.ico'))output.push('-c:v','bmp','-pix_fmt','bgra','-f','ico');
      else output.push('-f','image2','-update','1');
      output.push(path.join(dir,name));
    }
    await run('ffmpeg',['-nostdin',...args,...output],options);
    for(const name of Object.keys(targets))if(!fs.statSync(path.join(dir,name)).size)bad('图片生成失败');
  }catch(e){if(e.status)throw e;bad(e.code==='ENOENT'?'未安装 FFmpeg 或 ffprobe，请更新容器':'无法处理图片，请重新导出为 PNG 或 JPG 后重试');}
  finally{await fs.promises.unlink(input).catch(()=>{});}
}
module.exports=function({db,dataDir,json,auth,readBody}){
  const assets=path.join(__dirname,'..','public');
  const base=path.join(dataDir,'branding'),builtin=path.join(assets,'defaults');
  // The original office ICO declares 256px but embeds a 512px image. Serve
  // normalized copies only for that exact file; respect replacement ICOs.
  const officeFile=path.join(assets,'favicon.ico');
  const officeHash=fs.existsSync(officeFile)?createHash('sha256').update(fs.readFileSync(officeFile)).digest('hex'):'';
  const normalized=officeHash==='1d1f3c9b44962336ea1ae60d4817b990bd105ce2b95258bfe6e15e8797c8f3ae';
  db.exec('CREATE TABLE IF NOT EXISTS branding (id INTEGER PRIMARY KEY CHECK(id=1), config TEXT NOT NULL)');
  let state={...defaults,...JSON.parse(db.prepare('SELECT config FROM branding WHERE id=1').get()?.config||'{}')};
  // Migration from the old built-in company presets: keep only uploaded logo
  // ids and never reference a preset folder that no longer exists.
  state.logos=(Array.isArray(state.logos)?state.logos:[]).filter(id=>/^[a-f0-9-]{36}$/.test(id));
  if(state.logo&&!/^[a-f0-9-]{36}$/.test(state.logo))state.logo='';
  if(state.logo&&!state.logos.includes(state.logo))state.logos.push(state.logo);
  state.logos=state.logos.slice(-3);
  let writing=false;
  const version=()=>state.version||'default';
  const url=file=>file+'?v='+version();
  const keepDirs=()=>new Set([state.logo,state.cover,...(state.logos||[])].filter(Boolean));
  async function pruneDirs(){
    const keep=keepDirs();
    let dirs=[];try{dirs=await fs.promises.readdir(base);}catch{return;}
    for(const name of dirs)if(/^[a-f0-9-]{36}$/.test(name)&&!keep.has(name))await fs.promises.rm(path.join(base,name),{recursive:true,force:true}).catch(()=>{});
  }
  function view(){return {...state,logo:!!state.logo,logoId:state.logo,
    logos:(state.logos||[]).map(id=>({id,url:'/api/admin/branding/logo/'+id+'.png?v='+version()})),
    cover:!!state.cover,version:version()};}
  function html(text,route){
    const name=escape(state.name),page=route.startsWith('/admin')?'admin':route==='/play'?'play':route.startsWith('/login')?'login':'order';
    const title={admin:'音乐管理后台',play:'播放终端',login:'音源登录',order:'点歌台'}[page];
    const links=`<meta name="application-name" content="${name}"><meta name="apple-mobile-web-app-title" content="${name} · ${title}"><meta name="jukebox-default" content="${state.theme}">
      <link rel="icon" href="${url('/favicon.ico')}&amp;file=${officeHash.slice(0,10)}">${officeHash&&!normalized&&!(state.logo&&state.favicon)?'':`<link rel="icon" type="image/png" sizes="32x32" href="${url('/favicon-32.png')}">`}
      <link rel="apple-touch-icon" sizes="180x180" href="${url('/apple-touch-icon.png')}"><link rel="manifest" href="${url('/manifest.webmanifest')}&amp;page=${page}">`;
    return text.replace(/<meta name="apple-mobile-web-app-title"[^>]*>/g,'').replace(/<title>.*?<\/title>/,()=>`<title>${name} · ${title}</title>${links}`).replaceAll('@@NAME@@',()=>name).replaceAll('@@WELCOME@@',()=>escape(state.welcome)).replaceAll('@@LOGO@@',url('/logo.png'));
  }
  async function handle(req,res,u){
    const p=u.pathname;
    const preview=/^\/api\/admin\/branding\/logo\/([a-f0-9-]{36})\.png$/.exec(p);
    if(preview){
      if(auth.user(req)?.role!=='owner'){json(res,403,{error:'需要超级管理员权限'});return true;}
      const id=preview[1];
      if(!(state.logos||[]).includes(id)&&state.logo!==id){json(res,404,{error:'Logo 不存在'});return true;}
      try{
        const image=await fs.promises.readFile(path.join(base,id,'logo.png'));
        res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'private, no-cache'});res.end(image);
      }catch{json(res,404,{error:'Logo 文件不存在'});}
      return true;
    }
    if(p==='/api/admin/branding'){
      if(auth.user(req)?.role!=='owner'){json(res,403,{error:'仅超级管理员可设置品牌'});return true;}
      if(req.method==='GET'){json(res,200,view());return true;}
      if(req.method!=='POST'){json(res,405,{error:'请求方法错误'});return true;}
      if(writing){json(res,409,{error:'正在保存品牌设置，请稍后再试'});return true;}
      writing=true;const created=[];
      try{
        const b=await readBody(req,15*1024*1024);
        if(!b||typeof b!=='object')bad('无效设置');
        if(b.version!==version()){json(res,409,{error:'品牌配置已更新，请刷新页面'});return true;}
        const next=b.reset?{...defaults}:{...state};
        if(!b.reset){
          for(const key of ['name','welcome','theme'])if(typeof b[key]==='string')next[key]=b[key].trim();
          if(!next.name||next.name.length>24||next.welcome.length>80||!/^([a-f])?$/.test(next.theme))bad('名称限 1–24 字，欢迎语最多 80 字，请选择有效主题');
          for(const key of ['favicon','apple','android'])if(typeof b[key]==='boolean')next[key]=b[key];
          for(const key of ['logo','cover']){
            if(b[key]===null)next[key]='';
            else if(key==='logo'&&typeof b.logo==='string'&&!/^data:image\//i.test(b.logo)){
              if(!(state.logos||[]).includes(b.logo))bad('该 Logo 已不在最近上传列表中，请重新上传');
              next.logo=b.logo;
            }
            else if(b[key]!==undefined){
              const id=randomUUID(),dir=path.join(base,id);await fs.promises.mkdir(dir,{recursive:true});created.push(id);await convert(dir,key,b[key]);next[key]=id;
              if(key==='logo')next.logos=[...(state.logos||[]),id].slice(-3);
            }
          }
        }
        if(auth.user(req)?.role!=='owner'){json(res,403,{error:'请重新登录'});return true;}
        next.version=randomUUID();db.prepare('INSERT OR REPLACE INTO branding(id,config) VALUES(1,?)').run(JSON.stringify(next));
        created.push(state.logo,state.cover);state=next;await pruneDirs();json(res,200,view());
      }catch(e){json(res,e.status||400,{error:e.status?e.message:'未能保存，请检查图片和存储权限'});}
      finally{
        writing=false;
        const keep=keepDirs();for(const id of created)if(/^[a-f0-9-]{36}$/.test(id)&&!keep.has(id))fs.promises.rm(path.join(base,id),{recursive:true,force:true}).catch(()=>{});
      }
      return true;
    }
    if(p==='/manifest.webmanifest'){
      const page=u.searchParams.get('page'),start=['play','order','admin','login'].includes(page)?'/'+page:'/order';
      res.writeHead(200,{'Content-Type':'application/manifest+json','Cache-Control':'no-cache'});
      res.end(JSON.stringify({name:state.name,short_name:state.name,start_url:start,id:start,display:'standalone',icons:[192,512].map(n=>({src:url('/icon-'+n+'.png'),sizes:n+'x'+n,type:'image/png'}))}));return true;
    }
    if(!Object.hasOwn(files,p))return false;
    const category=p.startsWith('/favicon')?'favicon':p.startsWith('/apple')?'apple':p.startsWith('/icon-')?'android':null;
    const id=p==='/cover.jpg'?state.cover:category&&!state[category]?'':state.logo;
    let fallback=p==='/cover.jpg'?path.join(assets,'cover.jpg'):path.join(builtin,p.slice(1));
    if(category==='favicon'&&normalized)fallback=path.join(builtin,'office',p.slice(1));
    else if(p==='/favicon.ico'&&officeHash)fallback=officeFile;
    const selected=id?path.join(base,id,p.slice(1)):fallback;
    const buf=await fs.promises.readFile(selected).catch(()=>fs.promises.readFile(fallback));
    res.writeHead(200,{'Content-Type':files[p],'Cache-Control':'no-cache','Content-Length':buf.length});res.end(buf);return true;
  }
  return {html,handle};
};
