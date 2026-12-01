/** Reproducible local UI fixture: synthetic identities, temp/in-memory DB, GET-only API, no QQ. */
import { resolve, relative, isAbsolute } from 'path';
import { fixture, happyAI, input, proposal } from './fixtures';
import { demoCharacter } from '../../src/keeper/demo';
import { KeeperRuntime } from '../../src/keeper/runtime';
import { CharacterStore } from '../../src/commands/sheet/CharacterStore';
import { TokenStore } from '../../src/storage/TokenStore';
import { PlayerRoutes } from '../../src/api/PlayerRoutes';
import { ModeResolver } from '../../src/runtime/ModeResolver';
import { makeRuleReceipt, applyReceipt } from '../../src/keeper/rules';
import type { CampaignHandler } from '../../src/runtime/CampaignHandler';

const f=fixture();const now=new Date().toISOString();const roomId='WEBQA';
for(const userId of [101,102]) {
  const c=demoCharacter(userId,userId-101);
  f.db.run('INSERT INTO characters(id,player_id,name,occupation,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',[c.id,userId,c.name,c.occupation!,JSON.stringify({attributes:c.attributes,derived:c.derived,skills:c.skills,inventory:c.inventory}),now,now]);
}
f.db.run("INSERT INTO campaign_rooms(id,name,group_id,creator_qq_id,scenario_name,status,created_at,updated_at) VALUES (?,? ,990001,101,?,'reviewing',?,?)",[roomId,'本地验收 · 调查记录',f.pack.title,now,now]);
for(const id of [101,102])f.db.run('INSERT INTO campaign_room_members(room_id,qq_id,character_id,ready_at,joined_at) VALUES (?,?,?,?,?)',[roomId,id,`demo-${id}`,now,now]);
f.state.roomId=roomId;
f.state.facts=[{id:'public',text:'你们正在门厅，守夜员愿意听取来意。',audience:'all',refs:['radio-hall'],kind:'observation'},{id:'private',text:'老梁单独告诉你：广播里的问候先于他在门口说出的话。',audience:[101],refs:['radio-hall'],kind:'clue'},{id:'other-private',text:'OTHER_PLAYER_PRIVATE_CANARY',audience:[102],refs:[],kind:'improvisation'}];
applyReceipt(f.state,makeRuleReceipt('check',{key:'find',skill:'侦查',difficulty:'regular',bonus:0,purpose:'查找一份文件',success:'找到目标',failure:'花费十分钟仍未找到目标文件',pushFailure:'损坏唯一原件',category:'skill'},f.state,input(),f.pack,()=>80));
f.store.create(f.state);
const turn=f.store.newTurn(f.state,input('web-qa','我先询问守夜员的见闻。'));
f.store.commit(turn,structuredClone(f.state),{publicText:'门厅里的谈话暂时停了下来，大家可以继续商量。',privateTexts:[{userId:101,text:'你单独记录下广播时间差，其他调查员尚未听到这段交谈。'},{userId:102,text:'OTHER_PLAYER_MESSAGE_CANARY'}]},{proposal:proposal()});
const chars=new CharacterStore(f.db);const tokens=new TokenStore(f.db);const token=tokens.generate(101,990001);
const keeper=new KeeperRuntime({db:f.db,store:chars,aiClient:happyAI(),aiConfig:{chatModel:'qa',guardrailModel:'qa',openingModel:'qa',recapModel:'qa',imagePromptModel:'qa'},modeResolver:new ModeResolver()});
const api=new PlayerRoutes(f.db,tokens,chars,keeper as CampaignHandler);
const root=resolve('dist/web');
const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const url=new URL(req.url);
  if(url.pathname.startsWith('/api/')) {
    if(req.method!=='GET')return Response.json({error:'Read-only UI fixture'},{status:405});
    return await api.handle(req,url.pathname.slice('/api/player'.length))??Response.json({error:'Not Found'},{status:404});
  }
  const path=resolve(root,`.${decodeURIComponent(url.pathname)}`);const rel=relative(root,path);
  if(rel.startsWith('..')||isAbsolute(rel))return new Response('Forbidden',{status:403});
  const file=Bun.file(path);if(await file.exists()&&url.pathname.includes('.'))return new Response(file);
  return new Response(Bun.file(resolve(root,'index.html')));
}});
console.log(JSON.stringify({url:`http://127.0.0.1:${server.port}/player/rooms?id=${roomId}&token=${token}`,qaOnly:true}));
process.on('SIGINT',()=>{server.stop(true);f.db.close();process.exit(0);});
