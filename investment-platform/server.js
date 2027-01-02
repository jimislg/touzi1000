#!/usr/bin/env node
/* 个人投资工作平台 · 本地服务（零npm依赖）
 * 启动: node server.js  →  http://localhost:8307
 * 行情代理腾讯接口(qt.gtimg.cn)，服务端GBK转码，绕开浏览器CORS限制。
 * POST /api/config 以版本检查保存明确编辑；目标本金与审批证据只读
 */
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const PORT = process.env.PORT || 8307;
const ROOT = __dirname;
/* 本地默认只绑127.0.0.1；云端沙箱注入PORT环境变量时绑0.0.0.0（发布要求） */
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');

/* —— 显式配置来源：VPS使用CONFIG_SOURCE_MODE=local；cloud为保留的兼容通道 —— */
const sourceMode = process.env.CONFIG_SOURCE_MODE || 'cloud';
const store = sourceMode === 'local' ? null : require('./cloud-store');
const CORE = require('./public/investment-core');
const { createConfigService } = require('./config-service');
const configService = createConfigService({ store, sourceMode, file: path.join(ROOT,'config.json') });
const { createDecisionPreview } = require('./decision-preview');
const { readSupplement } = require('./research-supplement');
const researchSupplement = readSupplement(path.join(ROOT, 'public/research-supplement.json'));

function fetchRemote(url){ return new Promise((resolve,reject)=>{
  http.get(url, res=>{ if(res.statusCode!==200){res.resume();reject(new Error('上游HTTP '+res.statusCode));return;} const cs=[]; res.on('data',c=>cs.push(c)); res.on('end',()=>resolve(Buffer.concat(cs))); })
      .on('error', reject).setTimeout(8000, function(){ this.destroy(new Error('timeout')); });
});}

function fetchHTTPS(url){ return new Promise((resolve,reject)=>{
  https.get(url, {headers:{'User-Agent':'Mozilla/5.0','Referer':'https://data.eastmoney.com/'}},
    res=>{ if(res.statusCode!==200){res.resume();reject(new Error('上游HTTP '+res.statusCode));return;} const cs=[]; res.on('data',c=>cs.push(c)); res.on('end',()=>resolve(Buffer.concat(cs))); })
    .on('error', reject).setTimeout(10000, function(){ this.destroy(new Error('timeout')); });
});}

/* —— 分红实时数据：东财数据中心，近12个月已实施除息合计口径 —— */
const DIV_TTL=6*3600*1000; // 缓存6小时（分红数据低频变化，防接口封禁）
/* 股息页签缓存：分红历史落盘24h（失败10分钟后再试），日线收盘驻留内存30分钟 */
const DIVCORE=require('./public/dividend-core');
const HIST_TTL=24*3600*1000, HIST_RETRY=10*60*1000, KLINE_TTL=30*60*1000, klineCache=new Map();
const emptyCache=()=>({at:null,data:{}});
function readCache(f){const c=emptyCache();try{const j=JSON.parse(fs.readFileSync(path.join(ROOT,f),'utf8'));if(j&&j.data&&typeof j.data==='object')return{at:j.at||null,data:j.data};}catch(_){}return c;}
function writeCache(f,c){try{fs.writeFileSync(path.join(ROOT,f),JSON.stringify(c));}catch(_){}}
function cfgFx(){try{return JSON.parse(fs.readFileSync(path.join(ROOT,'config.json'))).hkdcnyFallback||0.9;}catch(_){return 0.9;}}
function parseHKAmount(txt){ // 港股PLAN_EXPLAIN解析，优先取港元口径
  if(!txt)return null;
  let m=txt.match(/相当于港币([\d.]+)/); if(m)return {amt:parseFloat(m[1]),cur:'HKD'};
  m=txt.match(/每股派港币([\d.]+)/);    if(m)return {amt:parseFloat(m[1]),cur:'HKD'};
  m=txt.match(/每股派(?:人民币)?([\d.]+)/); if(m)return {amt:parseFloat(m[1]),cur:'CNY'};
  return null;
}
async function fetchDividends(){
  const cfg=JSON.parse(fs.readFileSync(path.join(ROOT,'config.json')));
  // 汇率：1港元=fx人民币 → 人民币金额换港元 = ÷fx
  let fx=cfg.hkdcnyFallback||0.9;
  try{ const b=await fetchRemote('http://qt.gtimg.cn/q=whHKDCNY');
    const p=parseQuotes(new TextDecoder('gbk').decode(b)).whHKDCNY;
    if(p&&p.price)fx=p.price;
  }catch(_){}
  const now=Date.now(),cut=now-365*86400000, out={};
  for(const h of cfg.holdings){
    const sc=h.market==='HK'?h.code.split('.')[0].padStart(5,'0'):h.code.split('.')[0]; // 港股代码补齐5位(0700→00700)
    const url = h.market==='HK'
      ? `https://datacenter.eastmoney.com/securities/api/data/v1/get?reportName=RPT_HKF10_INFO_DIVIDEND&columns=ALL&filter=(SECURITY_CODE%3D%22${sc}%22)&pageNumber=1&pageSize=12&sortTypes=-1&sortColumns=NOTICE_DATE&source=F10&client=PC`
      : `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_SHAREBONUS_DET&columns=ALL&filter=(SECURITY_CODE%3D%22${sc}%22)&pageNumber=1&pageSize=12&sortColumns=EX_DIVIDEND_DATE&sortTypes=-1&source=WEB&client=WEB`;
    const out1={dps:0,source:'近12个月无已实施分红记录',asOf:new Date().toISOString().slice(0,10)};
    try{
      const j=JSON.parse((await fetchHTTPS(url)).toString('utf8'));
      if(j.success===false || !j.result || !Array.isArray(j.result.data))throw new Error('分红数据结构异常');
      const rows=j.result.data; const parts=[];
      for(const r of rows){
        const ex=r.EX_DIVIDEND_DATE||'';
        if(r.ASSIGN_PROGRESS&&r.ASSIGN_PROGRESS!=='实施分配')continue;
        if(!ex)continue;
        const exTime=new Date(ex.replace(' ','T')+(/(?:Z|[+-]\d{2}:\d{2})$/.test(ex)?'':'+08:00')).getTime();
        if(!Number.isFinite(exTime))throw new Error('分红除息日格式异常');
        if(exTime<cut||exTime>now)continue;
        if(h.market==='HK'){
          const p=parseHKAmount(r.PLAN_EXPLAIN); if(!p)throw new Error('港股分红金额无法解析');
          const hk=p.cur==='HKD'?p.amt:p.amt/fx;
          out1.dps+=hk; parts.push(`${r.ASSIGN_PERIOD||''}${hk.toFixed(4)}港元·除息${ex.slice(0,10)}`);
        }else{
          if(r.PRETAX_BONUS_RMB==null||String(r.PRETAX_BONUS_RMB).trim()===''||!Number.isFinite(Number(r.PRETAX_BONUS_RMB))||Number(r.PRETAX_BONUS_RMB)<0)throw new Error('A股分红金额缺失或异常');
          const a=Number(r.PRETAX_BONUS_RMB)/10; if(!a)continue;
          out1.dps+=a; parts.push(`${r.REPORT_DATE?r.REPORT_DATE.slice(0,4)+(new Date(r.REPORT_DATE).getMonth()<6?'中期':'年度')+'':''}${a.toFixed(4)}元·除息${ex.slice(0,10)}`);
        }
      }
      if(parts.length)out1.source='近12个月已实施除息合计：'+parts.join(' + ');
      out1.dps=Math.round(out1.dps*10000)/10000;
      out1.auto=true;
    }catch(e){ out1.dps=null; out1.source='接口失败，保留上次可信值'; out1.err=String(e); }
    out[h.code]=out1;
  }
  return {ok:true, fetchedAt:new Date().toISOString(), fx, dividends:out};
}

const parseQuotes = CORE.parseQuotes;
async function trustedQuotes(symbols){
  const buf=await fetchRemote('http://qt.gtimg.cn/q='+symbols.join(','));
  const quotes=parseQuotes(new TextDecoder('gbk').decode(buf));
  return {ok:CORE.missingSymbols(quotes,symbols).length===0,quotes};
}
const decisionConfigService={read:async()=>Object.assign(await configService.read(),{_researchSupplement:researchSupplement})};
const decisionPreview=createDecisionPreview({configService:decisionConfigService,fetchQuotes:trustedQuotes,core:CORE});

/* —— 大事记：关注池公告聚合（东财 np-anotice 接口，A股/港股同源）+ 分红除息事件 —— */
const EV_TTL=6*3600*1000;
let evFetching=null;
const EV_BAD=/减持|质押|冻结|诉讼|仲裁|立案|警示|处罚|问询|监管函|纪律处分|退市|风险提示|预亏|预减|下修|解禁|终止|撤销|违规|失信|评级下调|商誉减值|流拍|未能|延期回复|留置|调查|担保逾期|平仓|强赎|失败/;
const EV_GOOD=/回购|增持|要约|重组|收购|中标|签订|战略合作|预增|扭亏|业绩.{0,8}增|分红|派息|股息|激励|获批|核准|批准/;
const EV_REPORT=/年度报告|季度报告|半年度报告|中期报告|业绩快报|业绩预告|業績公告|業績|月報表|年报|季报|半年报/;
/* 程序性/存档类公告不入清单（核查意见、律师与审计文件、问询回复、摘要、激励回购注销的会计处理等） */
const EV_SKIP=/核查意见|法律意见|审计报告|评估报告|独立董事|独立财务顾问|前十大股东|问询函.{0,6}回复|回复.{0,8}问询|公告摘要|英文版|回购注销|通知债权人|完成暨|之核查/;
function evClassify(t){
  if(EV_SKIP.test(t))return null;
  if(EV_BAD.test(t))return 'bad';
  if(EV_REPORT.test(t))return 'report';
  if(EV_GOOD.test(t))return 'good';
  return null;
}
/* 公告全文 → 核心内容摘要：去表头/免责声明噪声，优先取含数字与金额的句子（无LLM，纯抽取式，2-3句封顶180字） */
function evSummarize(raw){
  if(!raw)return null;
  let t=String(raw).replace(/\r/g,'\n');
  t=t.replace(/[^\n]*证券代码[:：][^\n]*|[^\n]*证券简称[:：][^\n]*|公告编号[:：][^\n]*|股份代號[:：][^\n]*|股份代号[:：][^\n]*/g,'\n');
  t=t.replace(/[^\n]*保证[^。]*公告内容[^。]*。/g,'');
  t=t.replace(/香港交易及結算所有限公司[^。]*。|香港交易及结算所有限公司[^。]*。/g,'');
  t=t.replace(/\s+/g,' ').trim();
  if(t.length<12)return null;
  const sents=t.split(/(?<=[。！？!?])/).map(s=>s.trim()).filter(s=>s.length>=8&&s.length<=120);
  const key=sents.filter(s=>/\d|%|％|元|億|亿|股|港元|人民幣|人民币|收购|回购|终止|变更/.test(s));
  const pick=(key.length?key:sents).slice(0,3).join(' ');
  if(!pick)return null;
  return pick.length>180?pick.slice(0,180)+'…':pick;
}
async function evFetchSummary(url,hk){
  const m=url.match(/\/([A-Z0-9]+)\.html/);
  if(!m)return null;
  try{
    /* 东财内容接口 WAF 敏感：裸 curl 可通，带浏览器头/node https 均被拒 → 系统默认参数裸抓 */
    const buf=await new Promise((resolve,reject)=>{
      const c=spawn('curl',['-s','--max-time','8',`https://np-cnotice-stock.eastmoney.com/api/content/ann?art_code=${m[1]}&client_source=web&client=web&notice_type=${hk?'H':'A'}`],{stdio:['ignore','pipe','ignore']});
      let out=[];c.stdout.on('data',d=>out.push(d));c.on('close',code=>code===0?resolve(Buffer.concat(out)):reject(new Error('curl exit '+code)));c.on('error',reject);
    });
    const j=JSON.parse(buf.toString('utf8'));
    return evSummarize((j.data||{}).notice_content);
  }catch(_){return null;}
}
async function fetchAnnouncements(hk,code){
  const url=`https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=20&page_index=1&ann_type=${hk?'H':'A'}&client=web&stock_list=${code}`;
  const j=JSON.parse((await fetchHTTPS(url)).toString('utf8'));
  const list=j&&j.data&&Array.isArray(j.data.list)?j.data.list:[];
  return list.map(r=>({date:String(r.notice_date||'').slice(0,10),title:String(r.title_ch||r.title||'').trim(),cols:(r.columns||[]).map(c=>c.column_name).join('/'),art:String(r.art_code||'')}))
    .filter(r=>/^\d{4}-\d{2}-\d{2}$/.test(r.date)&&r.title);
}
async function fetchEvents(){
  const cfg=JSON.parse(fs.readFileSync(path.join(ROOT,'config.json')));
  const universe=Array.isArray(cfg.universe)?cfg.universe:[];
  const now=Date.now(),cut=now-14*86400000;
  const nameByKey={};for(const s of universe)nameByKey[s.qt]=s.name||s.code;
  const evs=[];
  const tasks=universe.map(s=>({s,hk:(s.market||'')==='HK',code:(s.market||'')==='HK'?s.code.split('.')[0].padStart(5,'0'):s.code.split('.')[0]}));
  const BATCH=8;
  for(let i=0;i<tasks.length;i+=BATCH){
    await Promise.all(tasks.slice(i,i+BATCH).map(async t=>{
      try{
        for(const a of await fetchAnnouncements(t.hk,t.code)){
          const tm=new Date(a.date+'T00:00:00+08:00').getTime();
          if(!Number.isFinite(tm)||tm<cut||tm>now+86400000)continue;
          let title=a.title;
          if(/翌日披露报表|下一日披露报表/.test(title))continue; // 港股每日披露噪声
          let kind;
          const m=title.match(/^公告\s*[-—－]\s*(.+)/);
          if(m){ if(!t.hk)continue; title=a.cols||m[1]; kind='info'; } // 港股通用标题用分类栏目名
          else{ kind=evClassify(title); if(!kind)continue; } // 未命中关键词的常规公告不入清单
          if(title.length>60)title=title.slice(0,60)+'…';
          /* 原文链接：东财公告详情页（Mac app 点事件直接打开全文；A股/港股同一格式，已实测200） */
          const link=a.art?`https://data.eastmoney.com/notices/detail/${t.code}/${a.art}.html`:null;
          evs.push({date:a.date,code:t.s.code,name:nameByKey[t.s.qt]||t.s.code,kind,title,url:link});
        }
      }catch(_){} // 单只失败不影响整体
    }));
  }
  /* 分红除息事件：近7天已除息 + 未来60天待除息（复用股息页签明细缓存，缺缓存的标的不补抓） */
  try{
    const hc=readCache('divhist-cache.json');
    for(const s of universe){
      const key=s.qt,ent=hc.data[key];
      if(!ent||!Array.isArray(ent.list))continue;
      for(const r of ent.list){
        if(!r.ex)continue;
        const tm=new Date(r.ex+'T00:00:00+08:00').getTime();
        if(!Number.isFinite(tm))continue;
        const cur=r.cur==='HKD'?'港元':'元';
        if(r.state==='done'&&tm<=now&&tm>=now-7*86400000)
          evs.push({date:r.ex,code:s.code,name:nameByKey[s.qt]||s.code,kind:'div',title:`每股${r.dps}${cur}已除息（${r.period||''}）`});
        else if(r.state==='plan'&&tm>now&&tm<=now+60*86400000)
          evs.push({date:r.ex,code:s.code,name:nameByKey[s.qt]||s.code,kind:'div',title:`每股${r.dps}${cur}待除息（${r.period||''}）`});
      }
    }
  }catch(_){}
  evs.sort((a,b)=>a.date<b.date?1:a.date>b.date?-1:0);
  /* 同日同股同主题去重（标题前14字相同视为同一事件的多份文件） */
  const seen=new Set(),dedup=[];
  for(const e of evs){
    const k=e.code+'|'+e.date+'|'+e.title.slice(0,14);
    if(seen.has(k))continue;
    seen.add(k);dedup.push(e);
  }
  /* 收录历史（个股卡片数据底座）：按 date|code|title 去重增量合并，保留最近300条。
   * 摘要不在本函数内抓取——内容接口WAF限流敏感，由 evSummaryJob 每10分钟补1条，抓到永久收录。 */
  let hist={list:[]};
  try{const h=JSON.parse(fs.readFileSync(path.join(ROOT,'events-history.json'),'utf8'));if(Array.isArray(h.list))hist=h;}catch(_){}
  const hkeys=new Set(hist.list.map(x=>x.date+'|'+x.code+'|'+x.title));
  for(const e of dedup){const k=e.date+'|'+e.code+'|'+e.title;if(!hkeys.has(k)){hist.list.push(e);hkeys.add(k);}}
  /* 历史里已有摘要的条目回填给本轮事件 */
  for(const e of dedup){
    if(!e.summary){
      const he=hist.list.find(x=>x.date===e.date&&x.code===e.code&&x.title===e.title);
      if(he&&he.summary)e.summary=he.summary;
    }
  }
  hist.list.sort((a,b)=>a.date<b.date?1:a.date>b.date?-1:0);
  hist.list=hist.list.slice(0,300);
  hist.at=Date.now();
  try{fs.writeFileSync(path.join(ROOT,'events-history.json'),JSON.stringify(hist));}catch(_){}
  return {ok:true,at:Date.now(),events:dedup.slice(0,60),history:hist.list};
}

/* 摘要补抓任务：每10分钟最多1条（单请求/轮，对WAF最友好）。近30天缺摘要的公告按时间倒序逐条收敛。 */
function evSummaryJob(){
  let hist=null;
  try{hist=JSON.parse(fs.readFileSync(path.join(ROOT,'events-history.json'),'utf8'));}catch(_){return;}
  if(!hist||!Array.isArray(hist.list))return;
  const cut=Date.now()-30*86400000;
  const target=hist.list.find(e=>e.url&&e.kind!=='div'&&!e.summary&&new Date(e.date+'T00:00:00+08:00').getTime()>=cut);
  if(!target)return;
  evFetchSummary(target.url,(target.code||'').endsWith('.HK')).then(s=>{
    if(!s)return;
    target.summary=s;
    try{fs.writeFileSync(path.join(ROOT,'events-history.json'),JSON.stringify(hist));}catch(_){}
  }).catch(()=>{});
}
const evSummaryTimer=setInterval(evSummaryJob,10*60*1000);evSummaryTimer.unref();
setTimeout(evSummaryJob,20*1000).unref();


/* —— 访问口令闸门：config.json 存在 accessKey 时启用。
 * 线上发布后 URL 可能被他人碰见，而站内是全部持仓成本，必须口令保护。
 * 本地把 accessKey 删除或置空即可关闭闸门。 —— */
function gateCheck(req,res,u){
  let key=null;
  try{key=JSON.parse(fs.readFileSync(path.join(ROOT,'config.json'),'utf8')).accessKey||null;}catch(_){
    res.writeHead(503,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:false,err:'访问配置不可用'}));return false;
  }
  if(!key){
    if(HOST==='127.0.0.1'||process.env.LG_MOCK_CLOUD==='1')return true;
    res.writeHead(503,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:false,err:'请先配置访问口令'}));return false;
  }
  const cookies=(req.headers.cookie||'').split(/;\s*/).reduce((o,c)=>{const i=c.indexOf('=');
    if(i>0){try{o[c.slice(0,i)]=decodeURIComponent(c.slice(i+1));}catch(_){}}return o;},{});
  if(cookies.ak===key)return true;
  if(u.searchParams.get('key')===key){
    res.writeHead(302,{'Set-Cookie':`ak=${encodeURIComponent(key)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${req.socket&&req.socket.encrypted||req.headers['x-forwarded-proto']==='https'?'; Secure':''}`,'Location':u.pathname||'/'});
    res.end(); return false;
  }
  if(u.pathname.startsWith('/api/')){
    res.writeHead(401,{'Content-Type':'application/json; charset=utf-8'});
    res.end(JSON.stringify({ok:false,err:'unauthorized'})); return false;
  }
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
  res.end('<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>访问验证</title></head>'
    +'<body style="margin:0;font-family:-apple-system,\'PingFang SC\',sans-serif;display:flex;justify-content:center;align-items:flex-start;padding-top:16vh;background:#f4f6f9">'
    +'<form method="GET" style="text-align:center;background:#fff;padding:40px 48px;border-radius:14px;box-shadow:0 4px 24px rgba(0,0,0,.08)">'
    +'<h2 style="margin:0 0 6px;color:#1a2233">投资工作平台</h2>'
    +'<p style="margin:0 0 18px;color:#8a93a6;font-size:13px">请输入访问口令</p>'
    +'<input name="key" type="password" autofocus placeholder="访问口令" required'
    +' style="padding:10px 14px;border-radius:8px;border:1px solid #d8dee8;font-size:15px;width:200px;outline:none">'
    +'<button style="display:block;margin:16px auto 0;padding:10px 36px;border-radius:8px;border:0;background:#2563eb;color:#fff;font-size:15px;cursor:pointer">进入</button>'
    +'</form></body></html>');
  return false;
}

const server = http.createServer(async (req,res)=>{
  if(res.setHeader){res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Content-Type-Options','nosniff');}
  let u;try{u=new URL(req.url,'http://localhost');}catch(_){res.writeHead(400);res.end('{}');return;}
  if(!gateCheck(req,res,u))return;
  try{
    if(u.pathname==='/api/decision-preview'){
      if(req.method!=='GET'){res.writeHead(405,{'Content-Type':'application/json','Allow':'GET'});res.end(JSON.stringify({ok:false,err:'只读预览仅接受GET'}));return;}
      const keys=[...u.searchParams.keys()];
      if(keys.some(k=>!['code','revision'].includes(k))||new Set(keys).size!==keys.length){res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:false,err:'预览只接受单一code和revision，不接受客户端金额或资格覆盖'}));return;}
      try{
        const result=await decisionPreview({code:u.searchParams.get('code'),revision:u.searchParams.get('revision')});
        res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(result));
      }catch(e){res.writeHead(e.status||503,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify({ok:false,err:e.status?e.message:'服务端预览不可用，请稍后重试'}));}
      return;
    }
    if(u.pathname==='/api/quotes'){
      const symbols=u.searchParams.get('symbols')||'';
      if(!/^(?:(?:sh|sz)\d{6}|hk\d{5}|whHKDCNY)(?:,(?:(?:sh|sz)\d{6}|hk\d{5}|whHKDCNY))*$/.test(symbols)){
        res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:false,error:'行情代码格式错误'}));return;
      }
      const buf=await fetchRemote('http://qt.gtimg.cn/q='+symbols);
      const q=parseQuotes(new TextDecoder('gbk').decode(buf));
      const missing=CORE.missingSymbols(q,symbols);
      res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
      res.end(JSON.stringify({ok:missing.length===0, fetchedAt:new Date().toISOString(), quotes:q, missing}));
      /* 郎刚11-21：快照价自动跟随最近一次行情刷新落盘（异步，失败不影响行情返回） */
      if(missing.length===0&&q&&Object.keys(q).length){
        configService.refreshSnapshot(q).catch(e=>console.error('[snapshot] 写回失败：'+(e&&e.message||e)));
      }
      return;
    }
    if(u.pathname==='/api/dividends'){
      let cache=null;
      try{cache=JSON.parse(fs.readFileSync(path.join(ROOT,'divcache.json'),'utf8'));}catch(_){}
      const age=cache?Date.now()-new Date(cache.fetchedAt).getTime():Infinity;
      const send=(d,tag)=>{ res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}); res.end(JSON.stringify(Object.assign({},d,{tag})) ); };
      if(cache&&age<DIV_TTL){ // 新缓存直接返回；超过一半TTL则后台静默续期
        if(age>DIV_TTL/2) fetchDividends().then(d=>fs.writeFileSync(path.join(ROOT,'divcache.json'),JSON.stringify(d,null,2))).catch(()=>{});
        send(cache,'cache');
        return;
      }
      try{
        const d=await fetchDividends();
        fs.writeFileSync(path.join(ROOT,'divcache.json'),JSON.stringify(d,null,2));
        send(d,'fresh');
      }catch(e){
        if(cache)send(cache,'stale');
        else{ res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'}); res.end(JSON.stringify({ok:false,err:String(e)})); }
      }
      return;
    }
    if(u.pathname==='/api/config'&&req.method==='GET'){
      const cfg=await configService.read();
      cfg._researchSupplement=researchSupplement;
      res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
      res.end(JSON.stringify(cfg));return;
    }
    if(u.pathname==='/api/config'&&req.method==='POST'){
      const send=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));};
      let foreign=req.headers['sec-fetch-site']==='cross-site';
      if(req.headers.origin){try{foreign=foreign||new URL(req.headers.origin).host!==req.headers.host;}catch(_){foreign=true;}}
      if(foreign){send(403,{ok:false,err:'拒绝跨站保存'});return;}
      if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||'')){send(415,{ok:false,err:'请使用application/json'});return;}
      let body='',size=0,rejected=false;
      req.on('data',c=>{
        if(rejected)return;
        size+=Buffer.byteLength(c);
        if(size>256*1024){rejected=true;send(413,{ok:false,err:'请求体过大'});return;}
        body+=c;
      });
      req.on('end',async()=>{
        if(rejected)return;
        try{
          let patch;try{patch=JSON.parse(body);}catch(_){send(400,{ok:false,err:'JSON格式错误'});return;}
          const result=await configService.save(patch,patch&&patch.expectedRevision);
          send(200,result);
        }catch(e){send(e.status||500,{ok:false,err:e.status?e.message:'保存未完成，已保留本地记录，请重试'});}
      });return;
    }
    /* —— 股息页签：分红历史（东财明细）与日线收盘（腾讯）。文件缓存24h，防接口封禁；失败回吐上次缓存 —— */
    if(u.pathname==='/api/divhistory'||u.pathname==='/api/kline'){
      const one=/^(?:(?:sh|sz)\d{6}|hk\d{5})$/, many=/^(?:(?:sh|sz)\d{6}|hk\d{5})(?:,(?:(?:sh|sz)\d{6}|hk\d{5}))*$/;
      const send=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));};
      if(u.pathname==='/api/kline'){
        const sym=u.searchParams.get('symbol')||'', n=Math.min(Math.max(parseInt(u.searchParams.get('n'),10)||250,20),600);
        if(!one.test(sym)){send(400,{ok:false,err:'行情代码格式错误'});return;}
        const hit=klineCache.get(sym);
        if(hit&&Date.now()-hit.at<KLINE_TTL){send(200,{ok:true,source:'cache',rows:hit.rows.slice(-n)});return;}
        try{
          const j=JSON.parse((await fetchHTTPS(`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${sym},day,,,${n+40},qfq`)).toString('utf8'));
          const node=j&&j.data&&j.data[sym], raw=node&&(node.qfqday||node.day);
          if(!Array.isArray(raw)||!raw.length)throw new Error('日线数据结构异常');
          const rows=raw.map(r=>({d:String(r[0]),c:Number(r[2])})).filter(r=>Number.isFinite(r.c)&&r.c>0);
          klineCache.set(sym,{at:Date.now(),rows});
          send(200,{ok:true,source:'fresh',fetchedAt:new Date().toISOString(),rows:rows.slice(-n)});
        }catch(e){
          if(hit)send(200,{ok:true,source:'stale',rows:hit.rows.slice(-n)});
          else send(200,{ok:false,err:'日线获取失败：'+String(e.message||e)});
        }
        return;
      }
      const syms=(u.searchParams.get('symbols')||'').split(',').filter(Boolean);
      if(!syms.length||syms.length>20||!many.test(syms.join(','))){send(400,{ok:false,err:'行情代码格式错误或数量超限'});return;}
      const cache=readCache('divhist-cache.json'), need=syms.filter(s=>{const c=cache.data[s];return !c||(!c.err&&Date.now()-c.at>=HIST_TTL)||(c.err&&Date.now()-c.at>=HIST_RETRY);});
      if(need.length){
        let fx=cfgFx();
        try{ const p=parseQuotes(new TextDecoder('gbk').decode(await fetchRemote('http://qt.gtimg.cn/q=whHKDCNY'))).whHKDCNY; if(p&&p.price>0)fx=p.price; }catch(_){}
        for(const sym of need){
          const hk=sym.startsWith('hk'), sc=sym.slice(2);
          const url=hk
            ? `https://datacenter.eastmoney.com/securities/api/data/v1/get?reportName=RPT_HKF10_INFO_DIVIDEND&columns=ALL&filter=(SECURITY_CODE%3D%22${sc}%22)&pageNumber=1&pageSize=40&sortTypes=-1&sortColumns=NOTICE_DATE&source=F10&client=PC`
            : `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_SHAREBONUS_DET&columns=ALL&filter=(SECURITY_CODE%3D%22${sc}%22)&pageNumber=1&pageSize=60&sortColumns=EX_DIVIDEND_DATE&sortTypes=-1&source=WEB&client=WEB`;
          try{
            const j=JSON.parse((await fetchHTTPS(url)).toString('utf8'));
            if(j.success===false||!j.result||!Array.isArray(j.result.data))throw new Error('分红数据结构异常');
            const list=hk?DIVCORE.parseHKRows(j.result.data,fx,parseHKAmount):DIVCORE.parseARows(j.result.data);
            const old=cache.data[sym];
            cache.data[sym]={at:Date.now(),fx:hk?fx:undefined,cur:hk?'HKD':'CNY',list};
            if(old&&old.err)delete cache.data[sym].err;
          }catch(e){
            const old=cache.data[sym];
            cache.data[sym]=old&&old.list?Object.assign({},old,{err:String(e.message||e)}):{at:Date.now(),err:String(e.message||e),list:[]};
          }
        }
        writeCache('divhist-cache.json',cache);
      }
      const data={};for(const s of syms)data[s]=cache.data[s]||{list:[]};
      send(200,{ok:true,fetchedAt:new Date().toISOString(),data});
      return;
    }
    /* —— 大事记（2027-01-01）：关注池公告（东财 ann 接口）+ 分红除息（复用股息明细缓存）。
     * 关键词分类：bad利空 / good利好 / report财报 / div除息 / info港股披露；噪声（翌日披露报表、未命中关键词的常规公告）剔除。
     * 文件缓存6h，后台静默续期；首次调用返回 pending，Mac app 60s 轮询下一轮自动取到。 —— */
    if(u.pathname==='/api/events'){
      const send=(d,tag)=>{res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(Object.assign({},d,{tag})));};
      let cache=null;try{cache=JSON.parse(fs.readFileSync(path.join(ROOT,'events-cache.json'),'utf8'));}catch(_){}
      const age=cache&&cache.at?Date.now()-cache.at:Infinity;
      if(cache&&age<EV_TTL&&Array.isArray(cache.events)){send({ok:true,at:new Date(cache.at).toISOString(),events:cache.events,history:cache.history||[]},'cache');return;}
      if(!evFetching){
        evFetching=fetchEvents()
          .then(d=>{fs.writeFileSync(path.join(ROOT,'events-cache.json'),JSON.stringify(d));})
          .catch(e=>{try{fs.appendFileSync(path.join(ROOT,'server.log'),new Date().toISOString()+' events fetch: '+String(e&&e.stack||e)+'\n');}catch(_){}})
          .finally(()=>{evFetching=null;});
      }
      if(cache&&Array.isArray(cache.events))send({ok:true,at:cache.at?new Date(cache.at).toISOString():null,events:cache.events,history:cache.history||[]},'stale');
      else send({ok:false,pending:true,events:[],history:[]},'pending');
      return;
    }
    /* 旧 /api/sync 已由云数据库双写取代并移除（2026-10-07） */
    let p=u.pathname==='/'?'/index.html':u.pathname;
    const file=path.join(ROOT,'public',path.normalize(p));
    if(file.startsWith(path.join(ROOT,'public')+path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()){
      const ext=path.extname(file);
      const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.json':'application/json'}[ext]||'application/octet-stream';
      res.writeHead(200,{'Content-Type':mime,'Cache-Control':'no-store'});
      res.end(fs.readFileSync(file));
      return;
    }
    res.writeHead(404); res.end('Not Found');
  }catch(e){ res.writeHead(500,{'Content-Type':'application/json'}); res.end(JSON.stringify({ok:false,error:e.message})); }
});
const retryTimer=setInterval(()=>configService.retry().catch(()=>{}),30000);retryTimer.unref();
server.listen(PORT,HOST,()=>{
  console.log('投资工作平台已启动: http://'+(HOST==='0.0.0.0'?'0.0.0.0':'127.0.0.1')+':'+PORT);
}).on('error',e=>{
  if(e.code==='EADDRINUSE'){ // 已有健康实例在跑：安静退出，避免launchd反复拉起撞端口
    http.get('http://127.0.0.1:'+PORT+'/api/config',r=>{ console.log('端口已被健康实例占用，本实例退出'); process.exit(0); })
        .on('error',()=>{ console.error('端口被占用且探测失败: '+e.message); process.exit(1); });
  } else { console.error('监听失败: '+e.message); process.exit(1); }
});
/* 守护：未捕获异常只记日志不退出（配合launchd KeepAlive双保险） */
const logErr=t=>{ const line=new Date().toISOString()+' ['+t+'] '+ (arguments.length?'':'') + '\n';
  try{ fs.appendFileSync(path.join(ROOT,'server.log'),line); }catch(_){} };
process.on('uncaughtException',e=>{ try{fs.appendFileSync(path.join(ROOT,'server.log'),new Date().toISOString()+' uncaught: '+e.stack+'\n');}catch(_){} });
process.on('unhandledRejection',e=>{ try{fs.appendFileSync(path.join(ROOT,'server.log'),new Date().toISOString()+' unhandledRejection: '+String(e&&e.stack||e)+'\n');}catch(_){} });
