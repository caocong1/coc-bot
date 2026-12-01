/** Deliberately contains no scenario truth, hidden clocks, NPC goals or other players' private notes. */
export interface KeeperPlayerView {
  engine:'keeper-v1';sessionId:string;title:string;status:'running'|'paused'|'ended';version:number;elapsedMinutes:number;
  players:Array<{userId:number;name:string;location:string}>;
  knownFacts:Array<{id:string;text:string}>;
  investigator:{name:string;hp:number;hpMax:number;san:number;luck:number;mp:number;conditions:string[];inventory:string[]};
  pendingChoice:null|{skill:string;roll:number;target:number;difficulty:string;failure:string;pushFailure:string};
  pendingTurn:boolean;pendingDelivery:boolean;
  privateMessages:Array<{id:string;text:string}>;
}
