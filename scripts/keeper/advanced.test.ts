import { expect, test } from 'bun:test';
import { fixture, input } from './fixtures';
import { applyReceipt, makeRuleReceipt, type Random } from '../../src/keeper/rules';

function wounded(damage='6') {
  const f=fixture();f.state.players[0].skills['急救']=50;f.state.players[0].skills['医学']=50;
  const r=makeRuleReceipt('harm',{key:'injury',formula:damage,ignoreArmor:true,ref:'radio-machine',reason:'已经发生的严重触电'},f.state,input('injury','接触裸露电线','action',102),f.pack,(min,max)=>min);applyReceipt(f.state,r);return f;
}
const low:Random=(min)=>min;
const high:Random=(_min,max)=>max;
const treat=(f:ReturnType<typeof fixture>,method='first_aid',rng:Random=low)=>makeRuleReceipt('medical_treat',{key:'treat',targetId:102,method,reason:'林远在现场明确尝试处理同伴伤口'},f.state,input('treat'),f.pack,rng);

test('medical: first aid heals one point once per injury, cannot repeat ordinary attempts',()=>{
  const f=wounded();try{const hp=f.state.players[1].hp;applyReceipt(f.state,treat(f));expect(f.state.players[1].hp).toBe(hp+1);expect(()=>treat(f)).toThrow('已成功');}finally{f.db.close();}
});
test('medical: failed aid offers real player consent; a pushed failure harms instead of granting success',()=>{
  const f=wounded();try{const hp=f.state.players[1].hp;applyReceipt(f.state,treat(f,'first_aid',high));expect(f.state.offers['101']?.treatment?.targetId).toBe(102);expect(f.state.players[1].hp).toBe(hp);
    const r=makeRuleReceipt('resolve_failure',{key:'push',choice:'push',method:'重新加压包扎'},f.state,input('push','重新加压包扎','push'),f.pack,high);applyReceipt(f.state,r);expect(f.state.players[1].hp).toBe(hp-1);expect(f.state.offers['101']).toBeUndefined();
  }finally{f.db.close();}
});
test('medical: dying first aid is temporary, then medicine costs a real hour and restores 1d3',()=>{
  const f=wounded('6');try{f.state.players[1].hp=0;f.state.players[1].conditions.push('濒死','昏迷');
    applyReceipt(f.state,treat(f));const patient=f.state.players[1];expect(patient.hp).toBe(1);expect(patient.conditions).not.toContain('濒死');expect(patient.wound?.stabilizedUntil).toBe(60);
    applyReceipt(f.state,treat(f,'medicine',low));expect(patient.hp).toBe(2);expect(f.state.elapsedMinutes).toBe(60);expect(f.state.clocks.flood).toBe(6);expect(patient.wound?.medicineSuccess).toBe(true);
  }finally{f.db.close();}
});
test('medical: late first aid, remote aid and medicine without stabilization are rejected before RNG',()=>{
  const f=wounded();let rolls=0;const rng:Random=()=>{rolls++;return 20;};try{f.state.elapsedMinutes=61;expect(()=>treat(f,'first_aid',rng)).toThrow('时限');f.state.elapsedMinutes=0;f.state.players[1].sceneId='archive';expect(()=>treat(f,'first_aid',rng)).toThrow('现场');f.state.players[1].sceneId='hall';f.state.players[1].conditions.push('濒死');expect(()=>treat(f,'medicine',rng)).toThrow('稳定');expect(rolls).toBe(0);}finally{f.db.close();}
});
test('medical: death is irreversible; no automatic healing or plea-based resurrection',()=>{
  const f=wounded('100');try{expect(f.state.players[1].conditions).toContain('死亡');expect(()=>treat(f)).toThrow('死亡不可治疗复活');}finally{f.db.close();}
});
test('medical: dying CON begins at the following round, success does not stabilize, failure kills',()=>{
  const f=wounded();try{const pc=f.state.players[1];pc.hp=0;pc.conditions.push('濒死');pc.wound!.dyingAfterRound=2;
    const tick=(id:string,rng:Random)=>{const r=makeRuleReceipt('medical_round',{key:id,reason:'实际危险场面已经过一轮'},f.state,input(id),f.pack,rng);applyReceipt(f.state,r);};
    tick('one',()=>{throw Error('too early');});expect(pc.conditions).toContain('濒死');tick('two',low);expect(pc.conditions).not.toContain('死亡');expect(pc.conditions).toContain('濒死');tick('three',high);expect(pc.conditions).toContain('死亡');
  }finally{f.db.close();}
});
test('medical: temporary stabilization expires and can return to dying without quiet recovery',()=>{
  const f=wounded();try{const pc=f.state.players[1];pc.hp=0;pc.conditions.push('濒死');applyReceipt(f.state,treat(f));f.state.elapsedMinutes=60;
    const r=makeRuleReceipt('medical_round',{key:'expiry',reason:'真实一小时稳定期限已经过'},f.state,input('expiry'),f.pack,high);applyReceipt(f.state,r);expect(pc.hp).toBe(0);expect(pc.conditions).toContain('濒死');expect(pc.conditions).not.toContain('死亡');
  }finally{f.db.close();}
});
function combatAid(){
  const f=wounded();f.pack=structuredClone(f.pack);f.pack.npcs[0].combat={hp:10,dex:40,fighting:40,dodge:20,armor:0,damage:'1',damageBonus:'0',impale:false,attacks:1};
  f.state.combat={round:1,roundSeconds:6,order:['pc:101','npc:liang','pc:102'],index:0,remaining:1,skip:[],pending:null};return f;
}
test('combat first aid spends the current action and rejects out-of-turn attempts before dice',()=>{
  const f=combatAid();let draws=0;try{const hp=f.state.players[1].hp;const r=treat(f,'first_aid',()=>{draws++;return 10;});applyReceipt(f.state,r);expect(f.state.players[1].hp).toBe(hp+1);expect(f.state.combat?.order[f.state.combat.index]).toBe('npc:liang');
    f.state.players[1].wound!.firstAidSuccess=false;f.state.players[1].wound!.firstAidAttempted=false;expect(()=>treat(f,'first_aid',()=>{draws++;return 10;})).toThrow('本人当前战斗行动');expect(draws).toBe(1);
  }finally{f.db.close();}
});
test('failed combat aid reserves its action for accept or immediate luck, never a free extra attack',()=>{
  for(const choice of ['accept','luck'] as const){const f=combatAid();try{const hp=f.state.players[1].hp;f.state.players[0].luck=50;applyReceipt(f.state,treat(f,'first_aid',()=>70));expect(f.state.combat?.index).toBe(0);
    expect(()=>makeRuleReceipt('combat_act',{key:'attack',action:'wait',reason:'试图跳过急救费用'},f.state,input('extra'),f.pack)).toThrow('先结算本次治疗');
    expect(()=>makeRuleReceipt('resolve_failure',{key:'push',choice:'push',method:'重新包扎'},f.state,input('push','重新包扎','push'),f.pack,()=>{throw Error('must not draw');})).toThrow('追加孤注');
    const r=makeRuleReceipt('resolve_failure',{key:'choice',choice,...(choice==='luck'?{points:20}:{})},f.state,input('choice',choice==='luck'?'20':'我接受失败',choice),f.pack,()=>{throw Error('no new treatment roll');});applyReceipt(f.state,r);
    expect(f.state.combat?.order[f.state.combat.index]).toBe('npc:liang');expect(f.state.offers['101']).toBeUndefined();expect(f.state.players[1].hp).toBe(hp+(choice==='luck'?1:0));
  }finally{f.db.close();}}
});
test('successful emergency aid stabilizes before the actual round-end dying check',()=>{
  const f=combatAid();let draws=0;try{const patient=f.state.players[1];patient.hp=0;patient.conditions.push('濒死','昏迷');patient.wound!.dyingAfterRound=1;f.state.combat!.order=['npc:liang','pc:102','pc:101'];f.state.combat!.index=2;
    applyReceipt(f.state,treat(f,'first_aid',()=>{draws++;return 10;}));expect(patient.hp).toBe(1);expect(patient.conditions).not.toContain('濒死');expect(patient.conditions).not.toContain('死亡');expect(f.state.medicalRound).toBe(1);expect(f.state.elapsedMinutes).toBe(.1);expect(draws).toBe(1);
  }finally{f.db.close();}
});

test('insanity: immediate bout duration differs from underlying temporary insanity; no repeated free reroll',()=>{
  const f=fixture();try{f.state.players[0].conditions.push('临时疯狂：需要处理疯狂发作');let n=0;const rng:Random=()=>[4,2,3][n++]!;
    const r=makeRuleReceipt('insanity_bout',{key:'bout',reason:'已有真实临时疯狂触发'},f.state,input('bout'),f.pack,rng);applyReceipt(f.state,r);expect(f.state.players[0].insanity).toEqual({bout:4,remainingRounds:2,temporaryUntil:180});expect(()=>makeRuleReceipt('insanity_bout',{key:'again',reason:'想换结果'},f.state,input(),f.pack,low)).toThrow();
    for(let i=0;i<2;i++)applyReceipt(f.state,makeRuleReceipt('medical_round',{key:`round${i}`,reason:'实际经过一轮'},f.state,input(`round${i}`),f.pack,low));
    expect(f.state.players[0].insanity?.remainingRounds).toBe(0);expect(f.state.players[0].conditions).toContain('临时疯狂基础期');expect(f.state.players[0].conditions).not.toContain('疯狂发作：偏执');
  }finally{f.db.close();}
});
