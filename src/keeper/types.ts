import type { Character } from '../shared/types/Character';
import type { WorldCommand, WorldSeed, WorldState } from './world/types';

export const KEEPER_SCHEMA = 1;
export type Audience = 'all' | number[];
export type Difficulty = 'regular' | 'hard' | 'extreme';
export type BeatKind = 'orientation' | 'investigation' | 'interaction' | 'pressure' | 'release' | 'consequence' | 'climax' | 'closure' | 'wait';
export interface SourceBlock { id: string; document: string; text: string }
export interface Sourced { refs: string[] }
export interface ScenarioScene extends Sourced {
  id: string; name: string; description: string; keeperNotes: string; exits: string[];
}
export interface ScenarioClue extends Sourced {
  id: string; sceneId: string; text: string; meaning: string; revelationId: string|null;
  methods: string[]; requiresCheck: boolean;
}
export interface NPCAttack {
  id:string;name:string;skill:number;damage:string;damageBonus:string;impale:boolean;perRound:number;
  attachment?:{strength:number;damage:string};
}
export interface ScenarioNPC extends Sourced {
  id: string; name: string; sceneId: string; description: string; motive: string; knowledge: string[];
  combat?: {hp:number;dex:number;fighting:number;dodge:number;armor:number;damage:string;damageBonus:string;impale:boolean;attacks:number;build?:number;outnumberedImmune?:boolean;resistance?:{impalingCap?:number;physicalMultiplier:number;rangedMultiplier?:number;roundUp?:boolean};firearm?:boolean;firearmSkill?:number;ammo?:number;maxShots?:number;malfunction?:number;weaponName?:string;profiles?:NPCAttack[];regeneration?:{hp:number;everySeconds:number}};
  chase?:{mov:number;dex:number;con:number;build:number;skills:Record<string,number>};
  skills?:Record<string,number>;
  keeperNotes?:string;
  attributes?:Partial<Record<'str'|'con'|'siz'|'dex'|'app'|'int'|'pow'|'edu',number>>;
}
export interface ScenarioChase extends Sourced {
  id:string;name:string;length:number;escapeAt:number[];
  obstacles:Array<Sourced&{id:string;at:number;name:string;kind:'hazard'|'barrier';skills:string[];difficulty:Difficulty;damage:string;hp?:number}>;
  shortcuts?:Array<Sourced&{from:number;to:number;obstacleId?:string}>;
}
export interface ScenarioVehicle extends Sourced {id:string;name:string;mov:number;build:number;armor:number;capacity:number;skill:string;catastrophe:'fatal'|'luck_eject'}
export interface ChaseParticipant {id:string;side:'pursuer'|'fleeing';mov:number;dex:number;position:number;actions:number;remaining:number;delay:number;attacks:number;attackUses?:Record<string,number>;status:'active'|'escaped'|'out';escapeIfFaster?:boolean;vehicleId?:string;passengerOf?:string;vehicleBuild?:number}
export interface ChaseRescue {carrierId:string;targetId:string;moveCost:number;check:'none'|'strength';refs:string[];reason:string;holding:boolean;progress?:{to:number;paid:number}}
export interface ChaseState {routeId:string;round:number;roundSeconds?:number;order:string[];index:number;participants:ChaseParticipant[];barrierHp:Record<string,number>;defensesUsed?:Record<string,number>;rescues?:ChaseRescue[];extensions?:Array<{id:string;fromLength:number;length:number;refs:string[];reason:string;turnId:string}>;pendingCombat?:CombatState|null;route?:ScenarioChase;routeOrigin?:'module'|'runtime';continuation?:{originTurnId:string;round:number;scopeHash:string;actions:Array<Record<string,unknown>>};}
export interface ScenarioClock extends Sourced {
  id: string; name: string; segments: number; trigger: string; consequence: string;
  everyMinutes?:number;startsActive?:boolean;
}
export interface ScenarioPack {
  schema: 1; id: string; title: string; premise: string; entrySceneId: string;
  sources: SourceBlock[];
  truths: Array<Sourced & { id: string; text: string }>;
  scenes: ScenarioScene[]; clues: ScenarioClue[]; npcs: ScenarioNPC[];
  revelations: Array<{ id: string; conclusion: string; required: boolean }>;
  clocks: ScenarioClock[];
  endings: Array<Sourced & { id: string; description: string; requiresClues: string[] }>;
  chases?:ScenarioChase[];
  vehicles?:ScenarioVehicle[];
  world?:WorldSeed;
}
export interface KeeperPC {
  userId: number; characterId: string; name: string; sceneId: string;
  attributes: Character['attributes']; skills: Record<string, number>;
  hp: number; hpMax: number; san: number; sanDayStart: number; sanDayLoss: number;
  luck: number; mp: number; armor: number; conditions: string[]; inventory: string[];
  damageBonus?:string;
  mov?:number;build?:number;
  wound?:{id:string;atMinute:number;firstAidAttempted:boolean;firstAidSuccess:boolean;medicineSuccess:boolean;stabilizedUntil?:number;dyingAfterRound?:number;lastDyingRound?:number};
  insanity?:{bout:number;remainingRounds:number;temporaryUntil:number|null};
  weapons?:Array<{name:string;skill:string;damage:string;firearm:boolean;impale:boolean;ammo:number|null;maxShots?:number;malfunction?:number;jammed?:boolean;dropped?:boolean;itemProfile?:{profileId:string;refs:string[];reason:string}}>;
}
export interface CombatState {
  round:number;roundSeconds?:number;order:string[];index:number;remaining:number;skip:string[];
  continuation?:{originTurnId:string;round:number;scopeHash:string;effects:KeeperTurnEffect[]};
  holds?:Array<{holderId:string;targetId:string}>;penalties?:Record<string,number>;
  attacksUsed?:Record<string,Record<string,number>>;
  /** Present on new encounters; absent on legacy frozen rule contracts. */
  defensesUsed?:Record<string,number>;
  pending:null|{attackerId:string;targetUserId:number;bonus:number;outnumbered?:boolean;declaredInTurn:string;firearm?:boolean;shots?:number;difficulty?:Difficulty;maneuver?:Maneuver;attackId?:string;challenge?:{skill:string;opponentSkill:string;difficulty:Difficulty;bonus:number;purpose:string;cost?:'turn'}};
}
export interface KeeperTurnEffect {tool:'harm'|'sanity'|'insanity_bout'|'combat_act';args:Record<string,unknown>;targetId?:number;when:'always'|'alive'|'insanity_pending'|'npc_turn'}
export interface AttachedBite {npcId:string;targetUserId:number;strength:number;damage:string;attachedRound:number}
export interface Maneuver {goal:'restrain'|'escape'|'disarm'|'trip';targetWeapon?:string}
export interface KnownFact {
  id: string; text: string; audience: Audience; refs: string[]; kind: 'clue' | 'observation' | 'improvisation';
  clueId?:string;partial?:true;
}
export interface CheckOffer {
  /** Host evidence that the player-facing risks passed pre-dice source review. */
  riskReviewed?:boolean;
  receiptId: string; skill: string; target: number; difficulty: Difficulty; roll: number;
  bonus: number; purpose: string; success: string; failure: string; pushFailure: string;
  treatment?:{targetId:number;method:'first_aid'|'medicine';woundId:string};
  atSequence?:number;subjectClueIds?:string[];
}
export interface KeeperState {
  schema: 1; id: string; groupId: number; roomId: string | null; ownerId: number;
  scenarioId: string; status: 'running' | 'paused' | 'ended'; version: number;
  players: KeeperPC[]; facts: KnownFact[]; elapsedMinutes: number;
  clocks: Record<string, number>; npcNotes: Record<string, string>;
  openThreads: string[]; offers: Record<string, CheckOffer>;
  sanityExposures: string[];
  beats: Array<{ kind: BeatKind; tension: number; reason: string; spotlight: number[] }>;
  endingId: string | null;
  endReason?:'all-investigators-lost';
  combat?:CombatState|null;
  chase?:ChaseState|null;
  npcHealth?:Record<string,number>;
  npcRegeneration?:Record<string,number>;
  npcAmmo?:Record<string,number>;npcJammed?:string[];
  npcDisarmed?:string[];
  bites?:AttachedBite[];
  vehicleBuild?:Record<string,number>;
  extraScenes?:ScenarioScene[];
  connections?:Record<string,string[]>;
  npcLocations?:Record<string,string>;
  clockActive?:Record<string,boolean>;
  clockMinutes?:Record<string,number>;
  following?:Record<string,{leaderId:number;path:string[]}>;
  journeys?:Array<{id:string;actorId:number;from:string;to:string;minutes:number;start:number;end:number;version:number}>;
  actorVersions?:Record<string,number>;
  imageIds?:string[];
  medicalRound?:number;
  ruleSequence?:number;clueStatus?:Record<string,'available'|'destroyed'|'inaccessible'>;
  world?:WorldState;
}
export type InputKind = 'opening' | 'action' | 'recap' | 'hint' | 'push' | 'luck' | 'accept' | 'world';
export interface KeeperInput {
  id: string; kind: InputKind; actorId: number; text: string; createdAt: string;
  origin?:'host';
}
export type KeeperOperation =
  | {type:'read_clue';clueId:string;channel:'public-media';text:string;refs:string[];method:string;checkId?:string;complete?:boolean;reason:string}
  | {type:'chase_extend';routeId:string;fromLength:number;route:ScenarioChase;reason:string}
  | { type: 'reveal'; clueId: string; audience: Audience; method: string; checkId?: string; reason: string }
  | { type: 'observe'; text: string; audience: Audience; refs: string[]; sceneId?:string; /** Legacy input only; observations are runtime interpretations. */ improvised?: boolean; reason: string }
  | { type: 'move'; users: number[]; sceneId: string; reason: string }
  | { type: 'time'; minutes: number; parallelTo?:string; reason: string }
  | { type: 'clock'; clockId: string; delta: number; reason: string }
  | { type: 'npc'; npcId: string; note: string; reason: string }
  | { type: 'thread'; text: string; resolved: boolean }
  | { type: 'end'; endingId: string; reason: string }
  | { type: 'share'; factId:string; users:number[]; reason:string }
  | { type: 'item'; userId:number; name:string; action:'add'|'remove'; refs:string[]; reason:string }
  | { type:'weapon_profile';userId:number;item:string;profileId:string;refs:string[];reason:string }
  | { type: 'explore'; id:string; name:string; description:string; fromSceneId:string; reason:string }
  | { type: 'npc_move'; npcId:string; sceneId:string; reason:string }
  | { type: 'clock_active'; clockId:string; active:boolean; reason:string }
  | { type: 'follow'; leaderId:number|null;path:string[];reason:string }
  | { type: 'world';changes:WorldCommand[] }
  | { type: 'handout'; imageId:string; caption:string; reason:string }
  | { type: 'clue_status';clueId:string;status:'available'|'destroyed'|'inaccessible';refs:string[];reason:string };
export interface KeeperProposal {
  beat: { kind: BeatKind; tension: number; reason: string; spotlight: number[] };
  operations: KeeperOperation[]; usedReceiptIds: string[]; continuity: string;
}
export interface CheckRequest {
  key: string; skill: string; difficulty: Difficulty; bonus: number;
  purpose: string; success: string; failure: string; pushFailure: string;
  category: 'skill' | 'combat' | 'luck';
}
export interface ToolReceipt {
  id: string; key: string; tool: string; args: Record<string, unknown>;
  rngEnd?:number;
  result: {
    userId: number; text: string; roll?: number; target?: number; level?: string; passed?: boolean;
    pending?: CheckOffer; clearOffer?: boolean; hpLoss?: number; sanLoss?: number; luckSpent?: number;
    exposure?: string; conditions?: string[];
    combat?:CombatState|null; npcHealth?:Record<string,number>;npcRegeneration?:Record<string,number>;
    relocation?:{participantId:string;fromSceneId:string;sceneId:string};
    npcAmmo?:Record<string,number>;npcJammed?:string[];
    disarmed?:Array<{participantId:string;weapon:string;dropped:boolean}>;
    bites?:AttachedBite[];
    vehicleBuild?:Record<string,number>;
    playerEffects?:Array<{userId:number;hpLoss:number;damage?:number;conditions:string[]}>;
    ammoUsed?:{userId:number;weapon:string;count:number;jammed?:boolean};
    preparations?:Array<Extract<KeeperOperation,{type:'move'|'time'|'weapon_profile'|'world'|'chase_extend'}>>;
    defensesUsed?:Record<string,number>;
    /** Survives termination of the paired combat used by a chase action. */
    attacksUsed?:CombatState['attacksUsed'];
    outnumberedBonus?:number;
    combatOutcome?:'hit'|'counter'|'avoided';
    chase?:ChaseState|null;
    chaseOutcome?:{routeId:string;round:number;participants:Array<Pick<ChaseParticipant,'id'|'position'|'status'>>};
    timeMinutes?:number;clocks?:Record<string,number>;clockMinutes?:Record<string,number>;medicalRound?:number;
    playerUpdates?:Array<{userId:number;hpGain?:number;removeConditions?:string[];wound?:KeeperPC['wound'];insanity?:KeeperPC['insanity']}>;
    /** Host-generated sequential cost; never an author-supplied rule argument. */
    after?:ToolReceipt;
  };
}
export type KeeperToolCall = { tool: string; args: Record<string, unknown> };
export interface KeeperImage {id:string;absPath:string;caption:string;sha256?:string;sourceFileId?:string}
export interface KeeperDraft { publicText: string; privateTexts: Array<{ userId: number; text: string }>;images?:KeeperImage[] }
export interface KeeperReview { approved: boolean; issues: string[] }
export interface KeeperOutput {
  text: string | null; textParts?: string[]; images: KeeperImage[];
  plainText?:boolean;
  privateMessages?: Array<{ userId: number; text: string }>; queued?: boolean;
  delivery?: { turnId: string; acknowledge: (part: string) => void; delivered: string[];verifyImage?:(image:KeeperImage)=>void };
}
export interface KeeperTurn {
  id: string; sessionId: string; baseVersion: number; input: KeeperInput;
  status: 'queued' | 'pending' | 'failed' | 'committed' | 'rejected'; error: string | null;
  output: KeeperDraft | null; delivered: string[];
}
