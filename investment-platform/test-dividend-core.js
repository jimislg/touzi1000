#!/usr/bin/env node
/* 股息页签验收：纯函数口径 + 注入 DividendCore 的浏览器沙箱渲染。无磁盘写入、无网络。 */
const fs=require('fs'),path=require('path'),vm=require('vm'),assert=require('assert'),CORE=require('./public/investment-core'),DC=require('./public/dividend-core')
let n=0;const t=(name,f)=>{f();n++;console.log('  PASS '+name)};
const NOW=Date.parse('2026-12-24T10:00:00+08:00');
/* 沙箱固定时钟：页面 new Date()/Date.now() 全部钉在 NOW，测试不随真实日期漂移（防跨年炸弹） */
class FixedDate extends Date { constructor(...a){ a.length?super(...a):super(NOW) } static now(){ return NOW } }

/* —— 代码识别 —— */
t('resolveSymbol：各写法归一',()=>{
  assert.deepStrictEqual(DC.resolveSymbol('600036'),{sym:'sh600036',market:'A',code:'600036.SH'});
  assert.strictEqual(DC.resolveSymbol('000651.SZ').sym,'sz000651');
  assert.strictEqual(DC.resolveSymbol('300750').sym,'sz300750');
  assert.strictEqual(DC.resolveSymbol('515080').sym,'sh515080'); /* 场内基金按首位5→沪 */
  assert.strictEqual(DC.resolveSymbol('0700.HK').sym,'hk00700');
  assert.strictEqual(DC.resolveSymbol('00700').sym,'hk00700');
  assert.strictEqual(DC.resolveSymbol('8083').sym,'hk08083');
  assert.strictEqual(DC.resolveSymbol('hk09992').sym,'hk09992');
  assert.strictEqual(DC.resolveSymbol('hello'),null);assert.strictEqual(DC.resolveSymbol(''),null);
  assert.strictEqual(DC.resolveSymbol('1234567'),null);
});

/* —— 东财明细解析 —— */
const aRows=[
  {REPORT_DATE:'2025-12-31 00:00:00',EX_DIVIDEND_DATE:'2026-07-10 00:00:00',PRETAX_BONUS_RMB:10.03,ASSIGN_PROGRESS:'实施分配'},
  {REPORT_DATE:'2026-06-30 00:00:00',EX_DIVIDEND_DATE:null,PRETAX_BONUS_RMB:5.02,ASSIGN_PROGRESS:'预案'},
  {REPORT_DATE:'2025-06-30 00:00:00',EX_DIVIDEND_DATE:'2026-01-16 00:00:00',PRETAX_BONUS_RMB:10.13,ASSIGN_PROGRESS:'实施方案'},
  {REPORT_DATE:'2025-12-31 00:00:00',EX_DIVIDEND_DATE:'2026-07-10 00:00:00',PRETAX_BONUS_RMB:null,ASSIGN_PROGRESS:'实施分配',BONUS_IT_RATIO:3} /* 纯送转股不算现金分红 */
];
t('parseARows：每10股→每股、预案与实施分开、送转股剔除',()=>{
  const l=DC.parseARows(aRows);
  assert.strictEqual(l.length,3);
  assert.deepStrictEqual(l.map(x=>x.state),['done','plan','done']);
  assert.strictEqual(l[0].dps,1.003);assert.strictEqual(l[0].ex,'2026-07-10');assert.strictEqual(l[0].cur,'CNY');
  assert.strictEqual(l[1].ex,null);assert.strictEqual(l[2].dps,1.013);
});
t('parseHKRows：港元口径，人民币宣派按汇率折回',()=>{
  const amt=s=>!s||s.indexOf('每股派')<0?null:(s.indexOf('港币')>=0?{amt:1,cur:'HKD'}:{amt:0.85,cur:'CNY'});
  const l=DC.parseHKRows([{PLAN_EXPLAIN:'每股派港币1.0',EX_DIVIDEND_DATE:'2026-05-15 00:00:00',ASSIGN_PROGRESS:'实施方案',ASSIGN_PERIOD:'2025末期'},{PLAN_EXPLAIN:'每股派人民币0.85',EX_DIVIDEND_DATE:'2026-09-08 00:00:00',ASSIGN_PROGRESS:'实施方案'},{PLAN_EXPLAIN:'不派息',EX_DIVIDEND_DATE:'2026-01-01 00:00:00',ASSIGN_PROGRESS:'实施'}],0.85,amt);
  assert.strictEqual(l.length,2);assert.strictEqual(l[0].dps,1);assert.strictEqual(l[1].dps,1);assert.strictEqual(l[0].period,'2025末期');
});

/* —— 近12个月合计与连续年数 —— */
const hist=['2019-07-10','2020-07-10','2021-07-10','2022-07-10','2023-07-10','2024-07-10','2025-07-10','2026-01-16','2026-07-10'].map((d,i)=>({ex:d,dps:i>=7?1:2,state:'done'}));
t('trailing：只计近12个月已实施，连续年数逐年回数',()=>{
  const r=DC.trailing(hist,NOW);
  assert.strictEqual(r.parts.length,2);assert.strictEqual(r.dps,2);assert.strictEqual(r.streak,8);assert.strictEqual(r.lastEx,'2026-07-10');
  assert.strictEqual(DC.trailing([{ex:'2024-07-10',dps:1,state:'done'}],NOW).streak,0,'最近除息早于两年前=中断');
  assert.strictEqual(DC.trailing([{ex:'2025-07-10',dps:1,state:'done'}],NOW).streak,1,'当年未派但去年派过=连续');
  assert.strictEqual(DC.trailing([{ex:'2026-03-01',dps:1,state:'plan'}],NOW).dps,0,'预案不计入');
  assert.strictEqual(DC.priorYear(hist,NOW),2);
});

/* —— 新股测算（对照雪球截图口径） —— */
t('calcNew：整手取整，与中国平安/红利ETF截图一致',()=>{
  const a=DC.calcNew(1000000,54.90,2.73,100,0.2); /* 截图：49,686÷18,200股=2.73 */
  assert.deepStrictEqual([a.shares,a.invest],[18200,999180]);
  assert.strictEqual(a.gross,49686);assert.strictEqual(a.net,39748.8);
  const e=DC.calcNew(1000000,1.566,0.07,100,null);
  assert.deepStrictEqual([e.shares,e.invest],[638500,999891]);
  assert.strictEqual(DC.calcNew(100,54.90,2.73,100,0.2).affordable,false);
  assert.strictEqual(DC.calcNew(1000000,54.90,null,100,0.2),null,'每股分红缺失不当作0');
});
t('dropTable：持平/跌5%/跌10% 的股价损失与分红相抵',()=>{
  const r=DC.dropTable(100,54.94,2.73,0);
  assert.deepStrictEqual(r.map(x=>x.loss),[0,-274.7,-549.4,-1098.8]);
  assert.strictEqual(r[0].total,273);assert.strictEqual(r[1].total,-1.7);
  assert.deepStrictEqual(r.map(x=>x.breakeven),[true,false,false,false]);
});
t('priceStats：中位数与最大回撤',()=>{
  const s=DC.priceStats([{d:'1',c:10},{d:'2',c:12},{d:'3',c:6},{d:'4',c:11}],250);
  assert.strictEqual(s.median,10.5);assert.ok(Math.abs(s.maxDrawdownPct+50)<1e-9);assert.strictEqual(s.days,4);
  assert.strictEqual(DC.priceStats([],250),null);
});

/* —— 分红日历与回本 —— */
t('calendar：过去年份按实际除息日；未来年份整体后移一年',()=>{
  const p=DC.calendar(hist,2026,1000,1,NOW);
  assert.strictEqual(p.total,2000);assert.strictEqual(p.monthly[0],1000);assert.strictEqual(p.monthly[6],1000);assert.strictEqual(p.records.length,2);
  const f=DC.calendar(hist,2027,1000,1,NOW);
  assert.strictEqual(f.total,2000);assert.ok(f.records.every(x=>x.state==='estimate'&&x.date.startsWith('2027')));
  assert.strictEqual(DC.calendar(hist,2024,1000,1,NOW).total,2000);
  assert.strictEqual(DC.calendar(hist,2026,1000,0.85,NOW).total,1700,'港股按汇率折人民币');
});
t('recovered：只计持有起始日之后的除息',()=>{
  const r=DC.recovered(hist,'2026-02-01',1000,1,0.2,NOW);
  assert.deepStrictEqual([r.count,r.gross,r.net],[1,1000,800]);
  assert.strictEqual(DC.recovered(hist,'2026-12-25',1000,1,0.2,NOW).count,0);
  assert.strictEqual(DC.recovered(hist,null,1000,1,0.2,NOW),null);
});

/* —— 浏览器沙箱：四块渲染的真实输出 —— */
(async()=>{
  const html=fs.readFileSync(path.join(__dirname,'public/index.html'),'utf8');
  assert.ok(html.includes('<script src="/dividend-core.js"></script>'),'页面必须加载 dividend-core');
  assert.ok(html.includes('data-nav="income"')&&html.includes('data-workspace="income"'),'必须有股息页签');
  const js=html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1];assert.ok(js.indexOf('/* —— 启动 —— */')>0);
  const elements={},storage=new Map(),calls=[];
  const el=id=>elements[id]||(elements[id]={innerHTML:'',textContent:'',value:'',hidden:false,checked:false,style:{},dataset:{},_h:{},addEventListener(k,f){this._h[k]=f}});
  const cfg={cash:0,investable:0,cashYield:0,holdings:[{px:42,qt:'sh600036',dps:2,code:'600036.SH',cost:40,name:'招商银行',grade:'B',market:'A',shares:100,buyDate:'2026-02-01'}],universe:[{px:4.2,qt:'hk02020',dps:2.59,code:'02020.HK',name:'安踏体育',grade:'B',tiers:[],dividendTaxRate:0.2}]};
  const quotes={sh600036:{name:'招商银行',price:42,prevClose:41,pct:2.44},hk02020:{name:'安踏体育',price:80,prevClose:79},whHKDCNY:{price:0.85}};
  const context=vm.createContext({console,InvestmentCore:CORE,DividendCore:DC,Date:FixedDate,location:{hash:''},setTimeout:()=>0,clearTimeout(){},setInterval:()=>0,clearInterval(){},alert(){},
    document:{getElementById:el,querySelectorAll:s=>s==='[data-workspace]'?[]:[],querySelector:()=>null,documentElement:el('html'),activeElement:null,addEventListener(){}},window:{addEventListener(){}},
    localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
    fetch:async url=>{calls.push(url);
      if(url.startsWith('/api/divhistory'))return {ok:true,json:async()=>({ok:true,data:{sh600036:{cur:'CNY',list:hist}}})};
      if(url.startsWith('/api/kline'))return {ok:true,json:async()=>({ok:true,rows:[{d:'1',c:40},{d:'2',c:44}]})};
      return {ok:true,json:async()=>({ok:false})}}});
  vm.runInContext(js.slice(0,js.indexOf('/* —— 启动 —— */')),context);
  const run=c=>vm.runInContext(c,context),settle=()=>new Promise(r=>setImmediate(r));
  run('CFG='+JSON.stringify(cfg)+';Q='+JSON.stringify(quotes)+';$("dvAmt").value="1000000";renderDivid()');
  await settle();await settle();await settle();
  t('沙箱：新股价签默认选中持仓，按整手测算',()=>{
    const h=elements.dvHero.innerHTML;
    assert.ok(h.includes('¥47,600'),'税前=23800股×2；实际：'+h);assert.ok(h.includes('23,800 股'));assert.ok(h.includes('¥999,600'));
    assert.ok(h.includes('税后 ¥42,840'),'A股默认税率10%：47,600×0.9');
  });
  t('沙箱：近一年中位数/回撤/连续分红年数来自日线与分红历史',()=>{
    const s=elements.dvStats.innerHTML;
    assert.ok(s.includes('连续分红年数')&&s.includes('8 年'),s);assert.ok(s.includes('近一年最大回撤'),s);assert.ok(s.includes('较前一年'));
  });
  t('沙箱：抗跌表四行，持平行为正、跌10%行为负',()=>{
    const d=elements.dvDrop.innerHTML;assert.strictEqual((d.match(/<tr>/g)||[]).length,4);
    assert.ok(d.includes('class="up">+¥42,840'),'持平=税后分红42,840；实际：'+d);assert.ok(d.includes('class="down">-¥57,120'),'跌10%=−99,960+42,840；实际：'+d);
  });
  t('沙箱：持仓统计按人民币口径汇总，并估算已收回分红',()=>{
    const h=elements.dvHoldHero.innerHTML,s=elements.dvHoldStats.innerHTML;
    assert.ok(h.includes('¥200'),h);assert.ok(h.includes('总投资')&&h.includes('¥4,000'),h);
    assert.ok(h.includes('class="up">+¥100'),'持仓总盈亏=100×(42−40)');assert.ok(h.includes('+¥100'),'当日盈亏=100×(42−41)');
    assert.ok(s.includes('已收回分红（估算')&&s.includes('¥90'),s); /* 100股×1元×(1−10%持有期税率) */assert.ok(s.includes('参考剩余回本时间'),s);
  });
  t('沙箱：分红日历按月落位并给出全年记录',()=>{
    const Y=new Date(NOW).getFullYear(); /* 日历默认年份=沙箱固定时钟年份，与夹具绑定 */
    assert.strictEqual(elements.dvYear.textContent,String(Y));assert.ok(elements.dvCalTotal.textContent.includes('¥200'),elements.dvCalTotal.textContent);
    assert.strictEqual((elements.dvRecs.innerHTML.match(/class="dv-rec"/g)||[]).length,2);
    run('dvYear(1)');assert.ok(elements.dvCalTag.textContent.includes('估算'));assert.strictEqual(elements.dvYear.textContent,String(Y+1));
  });
  t('沙箱：试算输入不产生配置草稿（dirty 保持 false）',()=>{
    run('renderDividNew();dvQuery();dvYear(-1)');
    assert.strictEqual(run('dirty'),false);assert.strictEqual(run('JSON.stringify(editablePatch()).length>2'),false);
  });
  t('沙箱：DividendCore 缺席时整段静默跳过，不抛错',()=>{
    const c2=vm.createContext(Object.assign({},context,{DividendCore:undefined}));
    vm.runInContext(js.slice(0,js.indexOf('/* —— 启动 —— */')),c2);
    vm.runInContext('CFG={holdings:[],universe:[]};Q={};renderDivid()',c2);
  });
  console.log('\ndividend-core: '+n+' checks passed. No disk writes, no network.');
})().catch(e=>{console.error(e);process.exitCode=1});
