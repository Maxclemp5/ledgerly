import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {createHandler} from '../src/handler.mjs';

const verify=async token=>{
 if(token!=='qa-session')throw new Error('invalid token');
 return {uid:'manager-qa'};
};
function makeStore(){
 return {
  isManager:async()=>true,
  listManagerOrganizations:async()=>[{issuerOrgId:'issuer-qa'}]
 };
}
async function invoke(handler,body){
 const req=Readable.from([Buffer.from(JSON.stringify(body))]);
 req.method='POST';
 req.url='/v1/manager/nsave/statement-readiness';
 req.headers={authorization:'Bearer qa-session','content-type':'application/json'};
 let status=0,raw='';
 const res={writeHead(code){status=code;},end(value=''){raw+=value;}};
 await handler(req,res);
 return {status,body:JSON.parse(raw)};
}
const baseBody={
 customerId:'cus_qa',
 accountReference:'nsave_acct_qa',
 from:'2026-11-01',
 to:'2026-11-24'
};
const profile={data:{customer:{id:'cus_qa',accounts:[
 {account_reference:'nsave_acct_qa',account_id:'acct_qa'}
]}}};
const statement={start:'2026-11-01',end:'2026-11-24',data:[
 {account_reference:'nsave_acct_qa',opening_cents:0,closing_cents:0,transactions:[]}
]};

test('statement readiness verifies selected account against fetched customer profile',async()=>{
 const calls=[];
 const nsave={
  configured:()=>true,
  getCustomer:async id=>{calls.push(['customer',id]);return profile;},
  getStatement:async(ref,period)=>{calls.push(['statement',ref,period]);return statement;}
 };
 const handler=createHandler({verify,store:makeStore(),nsave,logger:{warn(){},error(){}}});
 const result=await invoke(handler,baseBody);
 assert.equal(result.status,200);
 assert.equal(result.body.data.accountReference,'nsave_acct_qa');
 assert.deepEqual(calls,[
  ['customer','cus_qa'],
  ['statement','nsave_acct_qa',{start:'2026-11-01',end:'2026-11-24'}]
 ]);
});

test('statement readiness rejects generic account IDs before contacting nSave',async()=>{
 let calls=0;
 const nsave={configured:()=>true,getCustomer:async()=>{calls++;},getStatement:async()=>{calls++;}};
 const handler=createHandler({verify,store:makeStore(),nsave,logger:{warn(){},error(){}}});
 const result=await invoke(handler,{...baseBody,accountReference:'acct_qa'});
 assert.equal(result.status,400);
 assert.equal(result.body.error.code,'BAD_INPUT');
 assert.equal(calls,0);
});

test('statement readiness refuses an account not linked to the selected customer',async()=>{
 let statementCalls=0;
 const nsave={
  configured:()=>true,
  getCustomer:async()=>({data:{customer:{id:'cus_qa',accounts:[
   {account_reference:'nsave_acct_other',account_id:'acct_other'}
  ]}}}),
  getStatement:async()=>{statementCalls++;return statement;}
 };
 const handler=createHandler({verify,store:makeStore(),nsave,logger:{warn(){},error(){}}});
 const result=await invoke(handler,baseBody);
 assert.equal(result.status,409);
 assert.equal(result.body.error.code,'NSAVE_ACCOUNT_REFERENCE_MISMATCH');
 assert.equal(statementCalls,0);
});

test('statement readiness returns safe diagnostics for an upstream HTTP 400',async()=>{
 const nsave={
  configured:()=>true,
  getCustomer:async()=>profile,
  getStatement:async()=>{throw Object.assign(new Error('upstream statement call failed'),{
   code:'NSAVE_API_ERROR',operation:'statement',upstreamStatus:400,
   upstreamCode:'INVALID_ACCOUNT_REFERENCE'
  });}
 };
 const logs=[];
 const handler=createHandler({verify,store:makeStore(),nsave,
  logger:{warn:(...args)=>logs.push(args),error(){}}});
 const result=await invoke(handler,baseBody);
 assert.equal(result.status,502);
 assert.equal(result.body.error.code,'NSAVE_STATEMENT_API_ERROR');
 assert.equal(result.body.error.diagnostics.operation,'statement');
 assert.equal(result.body.error.diagnostics.upstreamStatus,400);
 assert.equal(result.body.error.diagnostics.upstreamCode,'INVALID_ACCOUNT_REFERENCE');
 assert.equal(JSON.stringify(result.body).includes('upstream statement call failed'),false);
 assert.equal(logs.length,1);
 assert.equal(JSON.stringify(logs).includes('nsave_acct_qa'),false);
});
