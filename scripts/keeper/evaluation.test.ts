import {expect,test} from 'bun:test';
import {keeperLatencyValues,keeperReachedTurnIds} from './evaluation-metrics';

test('evaluation latency excludes preflight rejections without hiding expensive failed turns',()=>{
  const entries=[{index:0,committed:true,durationMs:30000},{index:1,committed:false,durationMs:1},{index:2,committed:false,durationMs:90000},{kind:'opening',durationMs:100000}];
  expect(keeperLatencyValues(entries,new Set(['keeper-input:s:long-0','keeper-input:s:long-2']),'s')).toEqual([30000,90000]);
});
test('evaluation latency retains old explicit accept and retry attempts by their durable input IDs',()=>{
  expect(keeperLatencyValues([{kind:'accept',index:2,durationMs:50},{kind:'retry',input:{id:'retry-id'},durationMs:70000}],new Set(['keeper-input:s:accept-2','retry-id']),'s')).toEqual([50,70000]);
});
test('failed host transport probes count as Keeper time even before an adapter attempt is written',()=>{
  const reached=keeperReachedTurnIds([{id:'world-1',status:'failed',trace_json:'[]'},{id:'rejected',status:'pending',trace_json:'[]'}],[{turnId:'world-1',phase:'transaction-author'},{turnId:'simulation-player',phase:'evaluation-player'}]);
  expect([...reached]).toEqual(['world-1']);expect(keeperLatencyValues([{kind:'world',turnId:'world-1',committed:false,durationMs:35536},{turnId:'rejected',committed:false,durationMs:1}],reached,'s')).toEqual([35536]);
});
