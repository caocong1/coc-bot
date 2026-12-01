import { expect, test } from 'bun:test';
import { KeeperRuntime } from '../../src/keeper/runtime';
import { ModeResolver } from '../../src/runtime/ModeResolver';
import { CharacterStore } from '../../src/commands/sheet/CharacterStore';
import type { KeeperOperation, KeeperProposal } from '../../src/keeper/types';
import { fixture, ScriptAI, proposal, acknowledge, input } from './fixtures';
import { makeRuleReceipt, applyReceipt } from '../../src/keeper/rules';

test('original scenario rehearsal: RP, private evidence, costly failure, alternate route and an earned ending',async()=>{
  const f=fixture();f.store.create(f.state);
  const clueText=f.pack.clues.find(c=>c.id==='clue-liang')!.text;
  const plans:Record<string,KeeperOperation[]>={
    deliver:[{type:'observe',text:'老梁看过停播令，说明主任在机房。',audience:'all',refs:['radio-hall'],improvised:true,reason:'玩家出示公文并问负责人'}],
    ask:[{type:'reveal',clueId:'clue-liang',audience:[101],method:'认真询问老梁今晚见闻',reason:'玩家单独问守夜员'}],
    share:[{type:'share',factId:'clue-liang',users:[102],reason:'玩家向同伴复述了老梁的说法'}],
    debate:[],
    archive:[{type:'move',users:[101],sceneId:'archive',reason:'玩家选择查资料'},{type:'time',minutes:5,reason:'走路并确认档案分类'}],
    research:[],
    accept:[{type:'time',minutes:10,reason:'玩家接受事先说明的查找失败后果'}],
    diagram:[{type:'reveal',clueId:'clue-diagram',audience:[101],method:'翻开设备草图',reason:'玩家直接阅读已看见的设备说明'}],
    back:[{type:'move',users:[101],sceneId:'hall',reason:'玩家回门厅'},{type:'time',minutes:2,reason:'收好记录并返回'}],
    outside:[{type:'explore',id:'improv-shelter',name:'门外避雨檐',description:'电台门外有一小段挡雨的木檐，能看见通向山下的步道。',fromSceneId:'hall',reason:'玩家想在原图之外看看撤退方向；不增加核心线索'},{type:'move',users:[101],sceneId:'improv-shelter',reason:'玩家走出门厅看看雨势'},{type:'time',minutes:3,reason:'观察步道是否还能走'}],
    return:[{type:'move',users:[101],sceneId:'hall',reason:'玩家自行决定返回'}],
    machine:[{type:'move',users:[101],sceneId:'machine',reason:'玩家带着记录去机房'},{type:'time',minutes:2,reason:'沿走廊前往'}],
    shutdown:[{type:'item',userId:101,name:'绝缘手套',action:'add',refs:['radio-machine'],reason:'玩家拿起眼前的手套并佩戴'},{type:'observe',text:'在绝缘防护下，原接地桥被恢复，随后主电源被关闭。',audience:[101],refs:['radio-truth','radio-machine'],improvised:false,reason:'玩家实际按已找到的说明操作原桥'},{type:'clock_active',clockId:'flood',active:false,reason:'接地恢复并停播，进水的异常源已解除'},{type:'time',minutes:2,reason:'依照步骤完成安全操作'},{type:'end',endingId:'safe-shutdown',reason:'玩家已经实际安全恢复接地并停播'}],
  };
  const ai=new ScriptAI((system,p)=>{
    if(system.includes('验收者'))return {approved:true,issues:[]};
    if(system.includes('叙述者')) {
      const fresh=p.known.facts.filter((fact:any)=>p.newFactIds.includes(fact.id)).map((fact:any)=>fact.text);
      return {text:fresh.join('\n')||'眼前的场景保持原样，留给你们讨论和行动的空间。'};
    }
    const key=p.input.id.split(':').at(-1)!;
    if(key==='diagram'&&p.trace.length===0)return {tool:'source',args:{id:'radio-archive'}};
    if(key==='research'&&!p.receipts.length)return {tool:'prepare_action',args:{key:'research-plan',operations:[]}};
    if(key==='research'&&!p.receipts.some((r:any)=>r.tool==='check'))return {tool:'check',args:{key:'search-log',skill:'图书馆使用',difficulty:'regular',bonus:0,purpose:'匆忙从杂乱报纸中寻找确切事故日期',success:'找到相应日期的报纸',failure:'查找十分钟仍没有找到目标日期',pushFailure:'撕裂唯一原件',category:'skill'}};
    const plan:KeeperProposal=proposal(plans[key]??[],p.receipts.map((r:any)=>r.id));
    if(key==='debate')plan.beat={kind:'wait',tension:1,reason:'玩家明确暂时只讨论，保留思考空间',spotlight:[101,102]};
    if(key==='shutdown')plan.beat={kind:'closure',tension:1,reason:'安全处理源头后收束，保留各人选择',spotlight:[101,102]};
    return {tool:'propose',args:plan};
  });
  const rt=new KeeperRuntime({db:f.db,aiClient:ai,store:new CharacterStore(f.db),aiConfig:{chatModel:'scripted',guardrailModel:'scripted-review',openingModel:'unused',recapModel:'unused',imagePromptModel:'unused'},modeResolver:new ModeResolver(),harness:{rng:()=>80}});
  const delivered:Array<{text:string|null;privateMessages?:Array<{userId:number;text:string}>}>=[];
  rt.setDelivery(async(_g,out)=>{delivered.push(out);acknowledge(out);});
  const sequence=[
    ['deliver','我出示停播令，请问负责人在哪里？'],['ask','我单独请老梁讲讲今晚遇到的异常。'],['share','我把老梁说的广播时间差复述给同伴。'],['debate','我先与同伴讨论，暂时不移动，也不动设备。'],['archive','我去档案室找资料。'],['research','我匆忙翻报纸，寻找那次事故的确切日期。'],['accept','我接受这次失败的后果。'],['diagram','我直接读抽屉里的设备草图。'],['back','我收好记录回门厅。'],['outside','我想去门外避雨的地方，先看看下山的步道。'],['return','我决定回门厅。'],['machine','我去机房按说明查看设备。'],['shutdown','我拿起绝缘手套戴好，恢复原接地桥，再关闭主电源。'],
  ];
  try {
    for(const [key,text] of sequence) {
      await rt.input(f.state.groupId,101,text,key==='accept'?'accept':'action',key);
      const state=f.store.state(f.state.id)!;
      expect(f.store.blocked(state.id)).toBeNull();
      if(key==='ask') {
        expect(delivered.at(-1)?.text??'').not.toContain(clueText);
        expect(delivered.at(-1)?.privateMessages?.[0].text).toContain(clueText);
        expect(rt.playerView(state.id,102)?.knownFacts.some(f=>f.id==='clue-liang')).toBe(false);
      }
      if(key==='share')expect(rt.playerView(state.id,102)?.knownFacts.some(f=>f.id==='clue-liang')).toBe(true);
      if(key==='debate'){expect(state.elapsedMinutes).toBe(0);expect(state.clocks.flood).toBe(0);expect(state.beats.at(-1)?.kind).toBe('wait');}
      if(key==='research'){expect(state.offers['101']).toBeDefined();expect(state.elapsedMinutes).toBe(5);}
      if(key==='accept'){expect(state.offers['101']).toBeUndefined();expect(state.elapsedMinutes).toBe(15);expect(state.clocks.flood).toBe(1);expect(state.facts.some(f=>f.id==='clue-log')).toBe(false);}
      if(key==='outside'){expect(state.extraScenes?.[0].id).toBe('improv-shelter');expect(state.elapsedMinutes).toBe(20);expect(state.clocks.flood).toBe(2);}
    }
    const final=f.store.state(f.state.id)!;
    expect(final.status).toBe('ended');expect(final.endingId).toBe('safe-shutdown');expect(final.elapsedMinutes).toBe(24);expect(final.clocks.flood).toBe(2);
    expect(final.players[0].inventory).toContain('绝缘手套');expect(final.players[1].sceneId).toBe('hall');
    expect(final.facts.some(f=>f.text.includes('回声不是可信的死者联络'))).toBe(false);
    expect(f.store.receipts(`keeper-input:${f.state.id}:research`)).toHaveLength(2);
    expect(f.db.query<{n:number},[]>('SELECT COUNT(*) n FROM keeper_events').get()?.n).toBe(sequence.length+1);
    expect(ai.calls.some(c=>c.payload.trace?.some((t:any)=>t.request?.tool==='source'))).toBe(true);
  } finally {f.db.close();}
});

test('bad choice requests do not strand a group or allow buying a critical success',async()=>{
  const f=fixture();
  try {
    const failed=makeRuleReceipt('check',{key:'failed',skill:'侦查',difficulty:'regular',bonus:0,purpose:'找一份隐藏文件',success:'找到',failure:'没找到',pushFailure:'丢失文件',category:'skill'},f.state,input(),f.pack,()=>80);applyReceipt(f.state,failed);f.state.players[0].luck=99;f.store.create(f.state);
    const ai=new ScriptAI((s,p)=>s.includes('验收者')?{approved:true,issues:[]}:s.includes('叙述者')?{text:'你接受了这次搜索无果。'}:{tool:'propose',args:proposal([],p.receipts.map((r:any)=>r.id))});
    const rt=new KeeperRuntime({db:f.db,aiClient:ai,store:new CharacterStore(f.db),aiConfig:{chatModel:'a',guardrailModel:'r',openingModel:'x',recapModel:'x',imagePromptModel:'x'},modeResolver:new ModeResolver()});
    expect((await rt.input(f.state.groupId,101,'1','luck','bad-low')).text).toContain('至少需要');
    expect((await rt.input(f.state.groupId,101,'79','luck','bad-critical')).text).toContain('大成功');
    expect(f.store.blocked(f.state.id)).toBeNull();expect(f.store.state(f.state.id)?.players[0].luck).toBe(99);
    const accepted=await rt.input(f.state.groupId,101,'我接受失败','accept','ok');acknowledge(accepted);expect(f.store.state(f.state.id)?.offers['101']).toBeUndefined();expect(f.store.blocked(f.state.id)).toBeNull();
  } finally {f.db.close();}
});
