export type WorldValue=string|number|boolean|null;
export interface WorldEntity {id:string;kind:'place'|'npc'|'pc'|'object'|'weather'|'animal'|'plant'|'process';name:string;locationId?:string;props:Record<string,WorldValue>;refs:string[];origin:'module'|'runtime'|'host'}
export interface WorldTest {entityId:string;key:string;known?:boolean;equals?:WorldValue}
export type WorldEffect={kind:'set';entityId:string;key:string;value:WorldValue}|{kind:'relocate';entityId:string;fromId:string;toId:string};
export interface WorldLink {id:string;kind?:'path'|'communication';fromId:string;toId:string;seconds:number;bidirectional:boolean;conditions:WorldTest[];refs:string[]}
export interface WorldRule {id:string;conditions:WorldTest[];effects:WorldEffect[];delaySeconds:number;once:boolean;refs:string[];reason:string}
export interface WorldConstraint {id:string;when:WorldTest[];requires:WorldTest[];refs:string[];reason:string}
export interface WorldTask {id:string;actorId?:string;startSecond:number;dueSecond:number;conditions:WorldTest[];effects:WorldEffect[];basis:string[];refs:string[];reason:string;status:'pending'|'done'|'cancelled'}
export interface WorldEvent {id:string;revision:number;atSecond:number;kind:'create'|'change'|'transfer'|'notice'|'plan'|'execute'|'cancel'|'host';entityIds:string[];before?:unknown;after?:unknown;causes:string[];refs:string[];reason:string;witnesses:string[];present:string[]}
export interface WorldKnowledge {eventId:string;mode:'witness'|'told'|'inferred';fromId?:string;conclusion?:string}
export interface WorldState {
  schema:1;revision:number;nowSecond:number;arrivedAt:Record<string,number>;entities:Record<string,WorldEntity>;links:Record<string,WorldLink>;
  rules:Record<string,WorldRule>;constraints:Record<string,WorldConstraint>;ruleActive:Record<string,boolean>;ruleFired:string[];tasks:Record<string,WorldTask>;
  knowledge:Record<string,WorldKnowledge[]>;lastEvents:WorldEvent[];pendingEvents:WorldEvent[];
}
export interface WorldSeed {entities:WorldEntity[];links:WorldLink[];rules:WorldRule[];tasks:WorldTask[];constraints?:WorldConstraint[]}
interface Why {refs:string[];reason:string;causes?:string[]}
export type WorldCommand=
  | ({kind:'create';entity:WorldEntity}&Why)
  | ({kind:'set';entityId:string;key:string;expected:{known:boolean;value?:WorldValue};value:WorldValue}&Why)
  | ({kind:'transfer';objectId:string;fromId:string;toId:string}&Why)
  | ({kind:'link';link:WorldLink}&Why)
  | ({kind:'reaction';rule:WorldRule}&Why)
  | ({kind:'plan';task:WorldTask}&Why)
  | ({kind:'cancel';taskId:string}&Why)
  | ({kind:'inspect';entityId:string;keys:string[];observers:string[]}&Why)
  | ({kind:'notice';speakerId:string;eventId:string;listeners:string[];mode:'witness'|'told'|'inferred';conclusion?:string}&Why);
