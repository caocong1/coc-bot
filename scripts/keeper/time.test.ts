import { expect, test } from 'bun:test';
import { fixture, input, proposal } from './fixtures';
import { parseProposal, reduceTurn } from '../../src/keeper/reducer';
import { timedEffect } from '../../src/keeper/advanced';
import { applyReceipt } from '../../src/keeper/rules';
import { contextState } from '../../src/keeper/context';

test('explicit route follow authorizes ordinary group travel once, not future risk or silent consent',()=>{
  const f=fixture();try {
    let s=reduceTurn(f.state,f.pack,input('consent','我跟林远去档案室','action',102),proposal([{type:'follow',leaderId:101,path:['archive'],reason:'周宁本人明确同意这段同行'}]),[]);
    s=reduceTurn(s,f.pack,input('walk','走，去档案室'),proposal([{type:'move',users:[101,102],sceneId:'archive',reason:'林远出发，周宁已授权同路同行'},{type:'time',minutes:5,reason:'同一段步行'}]),[]);
    expect(s.players.map(p=>p.sceneId)).toEqual(['archive','archive']);expect(s.elapsedMinutes).toBe(5);expect(s.following?.['102']).toBeUndefined();
    expect(()=>reduceTurn(f.state,f.pack,input(),proposal([{type:'move',users:[101,102],sceneId:'archive',reason:'擅自代替尚未授权的同伴'}]),[])).toThrow('队友需要');
    expect(()=>reduceTurn(s,f.pack,input(),proposal([{type:'move',users:[101,102],sceneId:'hall',reason:'假设仍然跟着'}]),[])).toThrow('队友需要');
  }finally{f.db.close();}
});
test('a confirmed concurrent walk uses a real prior journey, without charging its fifteen minutes twice',()=>{
  const f=fixture();try {
    const first=reduceTurn(f.state,f.pack,input('first'),proposal([{type:'move',users:[101],sceneId:'archive',reason:'林远先声明去档案室'},{type:'time',minutes:15,reason:'实际行程'}]),[]);first.version++;
    expect(contextState(first,102).journeys.map(j=>j.id)).toEqual(['first']);expect(contextState(first,101).journeys).toEqual([]);
    const second=reduceTurn(first,f.pack,input('second','我跟林远同时过去','action',102),proposal([{type:'move',users:[102],sceneId:'archive',reason:'周宁确认同一时间跟上'},{type:'time',minutes:15,parallelTo:'first',reason:'同一段同时行程'}]),[]);
    expect(second.elapsedMinutes).toBe(15);expect(second.clocks).toEqual(first.clocks);
    expect(()=>reduceTurn(first,f.pack,input('fake','','action',102),proposal([{type:'time',minutes:15,parallelTo:'first',reason:'没有走相同路线'}]),[])).toThrow('并行行程');
    first.actorVersions={...first.actorVersions,'102':first.version};
    expect(contextState(first,102).journeys).toEqual([]);expect(first.journeys).toHaveLength(1);
    expect(()=>reduceTurn(first,f.pack,input('late','','action',102),proposal([{type:'move',users:[102],sceneId:'archive',reason:'已经另行行动后才出发'},{type:'time',minutes:15,parallelTo:'first',reason:'虚假回拨'}]),[])).toThrow('并行行程');
  }finally{f.db.close();}
});
test('a future clock begins at activation, accumulates only active duration, and medicine uses the same clock arithmetic',()=>{
  const f=fixture();try {
    const pack=structuredClone(f.pack);pack.clocks[0].everyMinutes=60;pack.clocks[0].startsActive=false;
    let s=reduceTurn(f.state,pack,input(),proposal([{type:'time',minutes:59,reason:'危险源尚不存在'}]),[]);expect(s.clocks.flood).toBe(0);
    s=reduceTurn(s,pack,input(),proposal([{type:'clock_active',clockId:'flood',active:true,reason:'实际危险源已经形成'},{type:'time',minutes:1,reason:'开始后经过1分钟'}]),[]);expect(s.clocks.flood).toBe(0);
    s=reduceTurn(s,pack,input(),proposal([{type:'time',minutes:58,reason:'启用期间计时'},{type:'clock_active',clockId:'flood',active:false,reason:'危险源实际暂停'},{type:'time',minutes:100,reason:'停用期间'},{type:'clock_active',clockId:'flood',active:true,reason:'实际恢复'},{type:'time',minutes:1,reason:'累计满一小时'}]),[]);expect(s.clocks.flood).toBe(1);
    const r={id:'med',key:'med',tool:'medical_treat',args:{},result:{userId:101,text:'一小时治疗',...timedEffect(s,pack,60)}};applyReceipt(s,r);expect(s.clocks.flood).toBe(2);
  }finally{f.db.close();}
});
test('follow declarations are bounded paths from the actor and cancellation is explicit',()=>{
  const f=fixture();try {
    expect(()=>reduceTurn(f.state,f.pack,input(),proposal([{type:'follow',leaderId:102,path:['nonexistent'],reason:'不存在的路线'}]),[])).toThrow('逐段相连');
    expect(()=>parseProposal(proposal([{type:'time',minutes:10,parallelTo:'real',reason:'并行'}]),f.state)).not.toThrow();
    let s=reduceTurn(f.state,f.pack,input(),proposal([{type:'follow',leaderId:102,path:['archive'],reason:'本人明确愿意跟随'}]),[]);
    s=reduceTurn(s,f.pack,input(),proposal([{type:'follow',leaderId:null,path:[],reason:'本人改变主意'}]),[]);expect(s.following).toEqual({});
  }finally{f.db.close();}
});
