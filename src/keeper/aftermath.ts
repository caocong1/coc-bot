import type {KeeperInput,KeeperPC,KeeperState} from './types';

/** Physical inability, not fear, reluctance or a plot goal. */
export function physicallyIncapacitated(pc:KeeperPC):boolean {
  return pc.hp<=0||pc.conditions.some(c=>['死亡','昏迷','濒死','疯狂昏厥'].includes(c));
}
export function needsWorldTurn(state:KeeperState):boolean {
  if(state.status!=='running'||!state.players.length||!state.players.some(p=>!p.conditions.includes('死亡')))return false;
  const chase=state.chase;if(chase)return new Set(state.players.map(p=>p.sceneId)).size===1&&!chase.pendingCombat?.pending&&!!chase.order[chase.index]?.startsWith('npc:');
  const c=state.combat;return !!c&&!c.pending&&!!c.order[c.index]?.startsWith('npc:');
}
export function worldInput(state:KeeperState):KeeperInput {
  if(!needsWorldTurn(state))throw Error('当前不需要宿主NPC世界事务');
  const order=state.chase?.order??state.combat!.order,actor=state.players.find(p=>!p.conditions.includes('死亡')&&order.includes(`pc:${p.userId}`));if(!actor)throw Error('没有可归档的现场角色');
  const instruction=state.chase?'追逐轮到NPC且没有待定防御。按NPC实际位置、剩余行动、来源与动机处理当前先攻，到下一PC或新防御停下；不等待玩家重复输入，不替PC选择，不预定救援、死亡或结局。':state.players.every(physicallyIncapacitated)?'所有调查员均已失能。按NPC现有动机、位置、能力和已发生事件处理当前先攻；不能替PC选择行动，也不能凭空救援、加害或为结团预定死亡。':'战斗轮到NPC且没有待定防御。按NPC真实动机、知情、位置和行动处理，到下一PC或新的待定防御停下；只向真实可感知的清醒读者交付，不自动共享分线秘密，不等待玩家重复输入，不替PC选择。';
  return {id:`keeper-world:${state.id}:${state.version}`,kind:'world',origin:'host',actorId:actor.userId,createdAt:new Date().toISOString(),text:instruction};
}
