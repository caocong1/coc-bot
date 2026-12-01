/** Read-only diagnostic for isolated rehearsal databases. */
import { Database } from 'bun:sqlite';
import { resolve, relative, isAbsolute } from 'path';
const path=resolve(process.argv[2]??''),rel=relative(resolve('tmp'),path);if(rel.startsWith('..')||isAbsolute(rel))throw Error('Only tmp rehearsal databases');
const db=new Database(path,{readonly:true});
for(const row of db.query<{input_json:string;status:string;trace_json:string;error:string|null},[]>('SELECT input_json,status,trace_json,error FROM keeper_turns ORDER BY rowid DESC LIMIT 3').all()) {
  const trace=JSON.parse(row.trace_json);console.log(JSON.stringify({input:JSON.parse(row.input_json),status:row.status,error:row.error,trace:trace.map((t:any)=>t.phase==='transaction-review'?{phase:t.phase,review:t.review}:t.phase==='transaction-invalid'?t:process.argv.includes('--raw')?{phase:t.phase,output:t.output}:{phase:t.phase,outputCharacters:t.output?.length})}));
}
db.close();
