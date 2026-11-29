import {normalizeNsaveStatement} from './nsaveStatement.mjs';
import {URL} from 'node:url';

export class HttpError extends Error {
  constructor(status, code, message) { super(message); this.status=status; this.code=code; }
}
// Return response structure only: never include scalar values, account numbers,
// names, addresses, transaction descriptions, or other customer content.
function safeShape(value,depth=0){
  if(value===null)return {type:'null'};
  if(Array.isArray(value)){
    const first=value[0];
    return {type:'array',length:value.length,
      itemShape:first===undefined?null:safeShape(first,depth+1)};
  }
  if(typeof value==='object'){
    if(depth>=5)return {type:'object',truncated:true};
    const entries=Object.entries(value).slice(0,80);
    return {type:'object',fields:Object.fromEntries(entries.map(([key,v])=>
      [key,safeShape(v,depth+1)])),truncated:Object.keys(value).length>80};
  }
  return {type:typeof value};
}
// The nSave customer directory uses cus_<id> while the statement ledger uses
// nsave_cus_<id>. Resolve only this documented prefix translation, and never
// accept a ledger-provided reference as proof of account ownership by itself.
export function canonicalNsaveCustomerReference(customerId){
  if(/^nsave_cus_[A-Za-z0-9_-]+$/.test(customerId))return customerId;
  if(/^cus_[A-Za-z0-9_-]+$/.test(customerId))return 'nsave_'+customerId;
  return null;
}
// Verify customer/account association against a second authenticated nSave
// source rather than assuming that internal cus_* and nsave_cus_* IDs share a suffix.
// The nSave manager API uses the profile's account_reference as the
// authoritative binding. Different customer reference namespaces are not
// compared; account_id is compared if both sources supply it.
export function verifyNsaveCustomerAccountBinding(profilePayload,{customerId,accountReference,statementAccountReference,statementAccountId}){
  const isObject=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
  const objects=[],seen=new Set();
  function collect(x,depth=0){
    if(!isObject(x)||seen.has(x)||depth>6||objects.length>150)return;
    seen.add(x);objects.push(x);
    for(const [key,val] of Object.entries(x)){
      if(['data','customer','profile','banking','accounts','bank_accounts','bankAccounts','linked_accounts','linkedAccounts','items','results'].includes(key)){
        if(Array.isArray(val))val.slice(0,100).forEach(a=>collect(a,depth+1));
        else collect(val,depth+1);
      }
    }
  }
  collect(profilePayload);
  const selectedCustomerReference=canonicalNsaveCustomerReference(customerId);
  const customerIds=new Set(objects.flatMap(x=>[x.id,x.customer_id,x.customerId]
    .filter(v=>typeof v==='string').map(canonicalNsaveCustomerReference).filter(Boolean)));
  if(customerIds.size>0&&(customerIds.size!==1||!customerIds.has(selectedCustomerReference)))
    throw new Error('nSave customer detail identity differs from the selected customer');
  const profileAccountReference=x=>x.account_reference??x.accountReference??x.nsave_account_reference;
  const entries=objects.filter(x=>typeof profileAccountReference(x)==='string');
  const matched=entries.filter(x=>profileAccountReference(x)===accountReference);
  if(matched.length!==1)
    throw new Error('Selected account reference is not uniquely linked to the authenticated nSave customer profile');
  if(accountReference!==statementAccountReference)
    throw new Error('Statement account reference does not match the authenticated customer profile');
  // Prefer the selected account's own ID, not the customer's id. Both APIs
  // must agree if each explicitly exposes an account_id.
  const account=matched[0];
  const profileAccountId=account.account_id??account.accountId??null;
  if(profileAccountId!==null&&profileAccountId!==''&&
      statementAccountId!==null&&statementAccountId!==undefined&&statementAccountId!==''
      &&profileAccountId!==statementAccountId)
    throw new Error('Statement account ID does not match the authenticated customer profile');
  const routingRaw=account.routing_number??account.routingNumber??null;
  return {accountReference,accountId:account.account_id??account.accountId??null,
    routingNumber:typeof routingRaw==='string'?routingRaw.trim():''};
}
async function renderWithOpenPdf(statement){
  const base=process.env.LEDGERDESK_EMBEDDED_PDF_URL||process.env.PDF_STAMPER_URL;
  const token=process.env.PDF_STAMPER_TOKEN;
  if(!base||!token)throw new HttpError(503,'PDF_STAMPER_NOT_CONFIGURED','The approved OpenPDF rendering service is not configured.');
  // Render Free instances may need to wake after inactivity. A 502 from the
  // Render edge before our Java handler runs is retryable; invalid statement
  // data, authorization errors, and all other application errors are not.
  const payload=JSON.stringify(statement);
  let response;
  let networkFailure=false;
  const renderUrl=new URL('/render',base);
  const deadline=Date.now()+105000;
  // A separate Render Free service can be spun down after 15 minutes idle.
  // Never POST bank data until the no-auth /health endpoint is actually ready.
  // Health GET is safe to repeat; no customer details or credentials are sent.
  const healthUrl=new URL('/health',base);
  let healthy=false;
  for(let attempt=0;Date.now()<deadline-25000;attempt++){
    let healthStatus='network';
    try{
      const maxWait=Math.min(12000,deadline-Date.now()-25000);
      if(maxWait<=0)break;
      const health=await fetch(healthUrl,{method:'GET',signal:AbortSignal.timeout(maxWait)});
      healthStatus=health.status;
      if(health.ok){
        const data=await health.json().catch(()=>null);
        if(data?.status==='ok'){healthy=true;break;}
        healthStatus='invalid-health';
      }
    }catch{}
    console.warn('OpenPDF health readiness pending',healthStatus,'attempt',attempt+1);
    if(Date.now()+5000>=deadline-25000)break;
    await new Promise(resolve=>setTimeout(resolve,5000));
  }
  if(!healthy)
    throw new HttpError(503,'PDF_STAMPER_NOT_READY',
      'The OpenPDF Free service did not become ready. Check its Render instance health.');
  for(let attempt=0;attempt<4;attempt++){
    try {
      const remaining=deadline-Date.now();
      if(remaining<=0)break;
      response=await fetch(renderUrl,{
        method:'POST',
        headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/pdf'},
        body:payload,
        signal:AbortSignal.timeout(Math.min(remaining,35000))
      });
      networkFailure=false;
    } catch {
      response=undefined;
      networkFailure=true;
    }
    if(response&&!([502,503,504].includes(response.status)))break;
    if(attempt===3||deadline-Date.now()<3000)break;
    console.warn('OpenPDF upstream transient failure',response?.status??'network','retry',attempt+1);
    // Consume any failed response so pooled connections can be reused.
    if(response)await response.arrayBuffer().catch(()=>{});
    await new Promise(resolve=>setTimeout(resolve,Math.min(3000+attempt*4000,deadline-Date.now()-1000)));
  }
  if(!response){
    throw new HttpError(503,'PDF_STAMPER_UNAVAILABLE',
      networkFailure?'The OpenPDF service could not be reached after retrying.':
        'The OpenPDF rendering service is temporarily unavailable.');
  }
  if(!response.ok){
    // Do not log, forward or expose the verified customer's statement payload,
    // bearer token, or upstream error body. Status alone is safe to report.
    console.warn('OpenPDF service returned HTTP status', response.status);
    if(response.status===422){
      const issue=await response.json().catch(()=>({}));
      const permitted=new Set([
        'CUSTOMER_NAME_OVERFLOW','CUSTOMER_ADDRESS_OVERFLOW',
        'BANK_FIELD_OVERFLOW','TRANSACTION_DESCRIPTION_OVERFLOW',
        'FINANCIAL_VALUE_OVERFLOW','RENDER_INPUT_INVALID'
      ]);
      const reason=permitted.has(issue.code)?issue.code:'RENDER_INPUT_INVALID';
      throw new HttpError(422,'PDF_STAMPER_'+reason,
        'The statement data does not fit the approved PDF layout ('+reason+').');
    }
    if(response.status===401||response.status===403)
      throw new HttpError(503,'PDF_STAMPER_AUTH_FAILURE',
        'The OpenPDF service rejected the server authentication. Contact the administrator.');
    if(response.status===404)
      throw new HttpError(503,'PDF_STAMPER_ROUTE_NOT_FOUND',
        'The OpenPDF rendering route could not be reached. Contact the administrator.');
    if(response.status===429||response.status===502||response.status===503||response.status===504)
      throw new HttpError(503,'PDF_STAMPER_UPSTREAM_UNAVAILABLE',
        'The OpenPDF rendering server is temporarily unavailable (HTTP '+response.status+').');
    if(response.status>=500)
      throw new HttpError(503,'PDF_STAMPER_INTERNAL_FAILURE',
        'The OpenPDF renderer encountered an internal error (HTTP '+response.status+').');
    throw new HttpError(502,'PDF_STAMPER_UNEXPECTED_STATUS',
      'The OpenPDF renderer returned an unexpected HTTP status ('+response.status+').');
  }
  const type=response.headers.get('content-type')||'';
  if(!type.toLowerCase().includes('application/pdf'))
    throw new HttpError(502,'PDF_STAMPER_INVALID_RESPONSE','The OpenPDF service returned an invalid document response.');
  const bytes=Buffer.from(await response.arrayBuffer());
  if(bytes.length<1000||bytes.length>15_000_000||bytes.subarray(0,5).toString('ascii')!=='%PDF-')
    throw new HttpError(502,'PDF_STAMPER_INVALID_PDF','The OpenPDF service returned an invalid PDF.');
  return bytes;
}
function sendPdf(res,buffer,filename,origin=''){
  res.writeHead(200,{
    'content-type':'application/pdf',
    'content-length':String(buffer.length),
    'content-disposition':'attachment; filename="'+filename+'"',
    'cache-control':'no-store, private',
    'x-content-type-options':'nosniff',
    'referrer-policy':'no-referrer',
    'vary':'Origin',
    ...(origin?{'access-control-allow-origin':origin}:{})
  });
  res.end(buffer);
}
function send(res,status,data,origin='') {
  res.writeHead(status,{
    'content-type':'application/json; charset=utf-8',
    'cache-control':'no-store','x-content-type-options':'nosniff',
    'referrer-policy':'no-referrer','vary':'Origin',
    ...(origin ? {'access-control-allow-origin':origin} : {})
  });
  res.end(JSON.stringify(data));
}
async function readJson(req) {
  if (String(req.headers['content-type']||'').split(';')[0].trim()!=='application/json')
    throw new HttpError(415,'JSON_REQUIRED','Send an application/json request');
  let body=''; for await(const chunk of req) {
    body+=chunk.toString('utf8');
    if(Buffer.byteLength(body)>8192)throw new HttpError(413,'TOO_LARGE','Request too large');
  }
  try {
    const obj=JSON.parse(body);
    if(!obj||typeof obj!=='object'||Array.isArray(obj))throw new Error();
    return obj;
  }catch{throw new HttpError(400,'BAD_JSON','Expected a JSON object')}
}
function input(obj,key,max=120) {
  const v=obj[key];
  if(typeof v!=='string'||!v.trim()||v.length>max)
    throw new HttpError(400,'BAD_INPUT','Invalid '+key);
  return v.trim();
}
function validPeriod(obj) {
  const from=input(obj,'from',10),to=input(obj,'to',10);
  if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to))
    throw new HttpError(400,'BAD_DATES','Use YYYY-MM-DD');
  const a=Date.parse(from+'T00:00:00Z'),b=Date.parse(to+'T00:00:00Z');
  if(!Number.isFinite(a)||!Number.isFinite(b)||
     new Date(a).toISOString().slice(0,10)!==from||
     new Date(b).toISOString().slice(0,10)!==to||a>b||
     b-a>366*86400000||b>Date.now()+86400000)
    throw new HttpError(400,'BAD_DATES','Invalid reporting period');
  return {from,to};
}
async function principal(req,verify) {
  const h=req.headers.authorization||'';
  if(typeof h!=='string'||!/^Bearer \S+$/.test(h))
    throw new HttpError(401,'AUTH_REQUIRED','Sign in to continue');
  try {
    const p=await verify(h.slice(7));
    if(typeof p?.uid!=='string'||!p.uid)throw new Error();
    return p;
  }catch {throw new HttpError(401,'AUTH_REQUIRED','Session invalid or revoked')}
}
export function createHandler({verify,store,allowedOrigin='',logger=console,enableCustomerModule=false,nsave=null,pdfReadiness=null}) {
  if(typeof verify!=='function'||!store)throw new TypeError('Verification and storage required');
  return async (req,res)=>{
    const origin=allowedOrigin&&req.headers.origin===allowedOrigin?allowedOrigin:'';
    try {
      const url=new URL(req.url||'/','http://localhost');
      if(req.method==='GET'&&url.pathname==='/health')
        return send(res,200,{ok:true,service:'ledgerdesk-statement-api'},origin);
      if(req.method==='GET'&&url.pathname==='/health/openpdf'){
        // Operational probe: no auth token, statement fields, or upstream URL exposed.
        let upstream='network_error';
        const base=process.env.LEDGERDESK_EMBEDDED_PDF_URL||process.env.PDF_STAMPER_URL;
        if(!base)return send(res,503,{ok:false,upstream:'not_configured'},origin);
        try{
          const target=new URL('/health',base);
          const response=await fetch(target,{signal:AbortSignal.timeout(12000)});
          upstream=String(response.status);
          if(response.ok){
            const data=await response.json().catch(()=>null);
            if(data?.status==='ok')return send(res,200,{ok:true,upstream:'healthy'},origin);
            upstream='invalid_response';
          }
        }catch{}
        logger.warn('OpenPDF operational health probe failed',upstream);
        return send(res,503,{ok:false,upstream},origin);
      }

      if(req.method==='OPTIONS') {
        if(!origin)throw new HttpError(403,'ORIGIN_BLOCKED','Origin not allowed');
        res.writeHead(204,{
          'access-control-allow-origin':origin,
          'access-control-allow-methods':'GET,POST,PATCH,OPTIONS',
          'access-control-allow-headers':'Authorization,Content-Type',
          'access-control-max-age':'600','vary':'Origin'
        });
        return res.end();
      }
      if(req.headers.origin&&!origin)
        throw new HttpError(403,'ORIGIN_BLOCKED','Origin not allowed');
      const user=await principal(req,verify);
      if(req.method==='GET'&&url.pathname==='/v1/me/access'){
        const organizations=await store.listManagerOrganizations(user.uid);
        const pendingPasswordChange=await store.managerPasswordChangeNeeded?.(user.uid)||false;
        return send(res,200,{data:{manager:organizations.length>0,organizations,pendingPasswordChange}},origin);
      }
      // The legacy customer API belongs to a future independent Ledger API module.
      // In this organization-level Manager portal it remains disabled by default.
      if(!enableCustomerModule&&url.pathname.startsWith('/v1/me/'))
        throw new HttpError(404,'NOT_FOUND','Customer module is not available on this service');
      if(req.method==='GET'&&url.pathname==='/v1/me/accounts')
        return send(res,200,{data:await store.listAccountsForUid(user.uid)},origin);
      if(req.method==='GET'&&url.pathname==='/v1/me/statement-requests')
        return send(res,200,{data:await store.listRequestsForUid(user.uid)},origin);
      if(req.method==='POST'&&url.pathname==='/v1/me/statement-requests') {
        const data=await readJson(req), accountId=input(data,'accountId',100),period=validPeriod(data);
        if(!/^[a-zA-Z0-9_-]{1,100}$/.test(accountId))throw new HttpError(400,'BAD_ACCOUNT','Invalid account ID');
        const account=await store.findAccountForUid(user.uid,accountId);
        if(!account)throw new HttpError(404,'NOT_FOUND','Account not found');
        if(account.verification_status!=='verified'||!account.issuer_org_id)
          throw new HttpError(409,'NOT_VERIFIED','Account is not verified by an issuer');
        const request=await store.createRequest({
          requesterUid:user.uid,customerId:account.customer_id,accountId:account.id,
          issuerOrgId:account.issuer_org_id,...period
        });
        return send(res,202,{data:request},origin);
      }
      const detail=/^\/v1\/me\/statement-requests\/([0-9a-f-]{36})$/.exec(url.pathname);
      if(req.method==='GET'&&detail) {
        const item=await store.getRequestForUid(user.uid,detail[1]);
        if(!item)throw new HttpError(404,'NOT_FOUND','Statement request not found');
        return send(res,200,{data:item},origin);
      }
      const download=/^\/v1\/me\/statements\/([0-9a-f-]{36})\/download$/.exec(url.pathname);
      if(req.method==='GET'&&download) {
        const item=await store.getRequestForUid(user.uid,download[1]);
        if(!item)throw new HttpError(404,'NOT_FOUND','Statement not found');
        // No PDF is delivered until a separately authorized issuer system is integrated.
        throw new HttpError(409,'ISSUER_NOT_CONNECTED','Issuer-certified PDF delivery is not configured');
      }
      // All manager data is scoped to active grants and issuer organizations in SQL.
      const managerPath=url.pathname.startsWith('/v1/manager/');
      if(managerPath&&!await store.isManager(user.uid)){
        throw new HttpError(403,'FORBIDDEN','Organization manager access required');
      }
      // Authenticated organization managers can pre-warm the renderer without
      // requesting or transmitting any customer data. The response never
      // exposes internal network addresses, tokens, or infrastructure details.
      if(req.method==='GET'&&url.pathname==='/v1/manager/pdf-readiness'){
        const organizations=await store.listManagerOrganizations(user.uid);
        if(!organizations.length)
          throw new HttpError(403,'NO_ORGANIZATION_ACCESS','No active manager organization grant');
        const readiness=pdfReadiness?.begin()||{status:'unavailable',ready:false,attempt:0,lastCheckedAt:null};
        return send(res,readiness.ready?200:202,{data:readiness},origin);
      }
      // nSave live customer data is available only to authenticated organization managers.
      if(url.pathname.startsWith('/v1/manager/nsave/')) {
        if(!nsave||!nsave.configured())
          throw new HttpError(503,'NSAVE_NOT_CONFIGURED','nSave API credentials are not configured on this service');
        if(req.method==='GET'&&url.pathname==='/v1/manager/nsave/customers'){
          const limit=Number(url.searchParams.get('limit')||50);
          const offset=Number(url.searchParams.get('offset')||0);
          if(!Number.isInteger(limit)||limit<1||limit>50||!Number.isInteger(offset)||offset<0)
            throw new HttpError(400,'BAD_PAGINATION','Use limit 1–50 and a nonnegative offset');
          return send(res,200,{data:await nsave.listCustomers({limit,offset})},origin);
        }
        const detail=/^\/v1\/manager\/nsave\/customers\/([A-Za-z0-9_-]{1,160})$/.exec(url.pathname);
        if(req.method==='GET'&&detail){
          const start=url.searchParams.get('start'),end=url.searchParams.get('end');
          if((start===null)!==(end===null))
            throw new HttpError(400,'BAD_DATES','Provide both start and end dates');
          if(start!==null)validPeriod({from:start,to:end});
          return send(res,200,{data:await nsave.getCustomer(detail[1],
            start===null?{}:{start,end})},origin);
        }
        if(req.method==='POST'&&url.pathname==='/v1/manager/nsave/statements/generate'){
          const data=await readJson(req);
          const customerId=input(data,'customerId',160);
          const accountReference=input(data,'accountReference',160);
          const {from,to}=validPeriod(data);
          if(!/^(?:cus_|nsave_cus_)[A-Za-z0-9_-]+$/.test(customerId)||
             !/^nsave_[A-Za-z0-9_-]+$/.test(accountReference))
            throw new HttpError(400,'BAD_INPUT','Invalid nSave customer or account reference');
          const organizations=await store.listManagerOrganizations(user.uid);
          if(!organizations.length)
            throw new HttpError(403,'NO_ORGANIZATION_ACCESS','No active manager organization grant');
          // Fetch the customer profile first; only use its verified account
          // reference to request an nSave statement for the selected period.
          const customerProfile=await nsave.getCustomer(customerId);
          let statement;
          try{
            // Profile ownership is checked before the statement API is called.
            const profileBinding=verifyNsaveCustomerAccountBinding(customerProfile,{
              customerId,accountReference,statementAccountReference:accountReference
            });
            const verifiedAccountReference=profileBinding.accountReference;
            const payload=await nsave.getStatement(verifiedAccountReference,{start:from,end:to});
            statement=normalizeNsaveStatement(payload,{accountReference:verifiedAccountReference,from,to});
            const checkedBinding=verifyNsaveCustomerAccountBinding(customerProfile,{
              customerId,accountReference:verifiedAccountReference,
              statementAccountReference:statement.accountReference,
              statementAccountId:statement.accountId
            });
            // Only use the verified nSave statement/account profile as routing sources.
            const statementRouting=statement.routingNumber||'';
            const profileRouting=checkedBinding.routingNumber||'';
            if(statementRouting&&profileRouting&&statementRouting!==profileRouting)
              throw new Error('nSave routing number differs between statement and account profile');
            const routingNumber=statementRouting||profileRouting;
            if(!/^[0-9]{9}$/.test(routingNumber))
              throw new Error('Verified nine-digit US routing number is unavailable for this account');
            statement=Object.freeze({...statement,routingNumber});
            if(!statement.organizationReference)
              throw new Error('Missing nSave organization reference');
            if(process.env.NSAVE_ORGANIZATION_REFERENCE&&
              statement.organizationReference!==process.env.NSAVE_ORGANIZATION_REFERENCE)
              throw new Error('Statement organization does not match configured nSave organization');
          }catch(error){
            const issue=new HttpError(409,error?.code||'STATEMENT_DATA_UNVERIFIED',
              'Statement not issued: '+String(error?.message||'nSave source data could not be verified').slice(0,220));
            if(error?.code==='NSAVE_CUSTOMER_REFERENCE_CONFLICT')issue.diagnostics=error.diagnostics;
            throw issue;
          }
          const pdf=await renderWithOpenPdf(statement);
          const audit={actorUid:user.uid,organizationReference:statement.organizationReference,
            customerReference:statement.customerReference,accountReference:statement.accountReference,
            requestReference:statement.requestReference,from,to};
          await store.recordStatementAudit({...audit,action:'statement.generated'});
          await store.recordStatementAudit({...audit,action:'statement.downloaded'});
          const filename='nsave-statement-'+from+'-to-'+to+'.pdf';
          return sendPdf(res,pdf,filename,origin);
        }
        if(req.method==='POST'&&url.pathname==='/v1/manager/nsave/statement-readiness'){
          const data=await readJson(req);
          const customerId=input(data,'customerId',160);
          const accountReference=input(data,'accountReference',160);
          const {from,to}=validPeriod(data);
          if(!/^(?:cus_|nsave_cus_)[A-Za-z0-9_-]+$/.test(customerId)||
             !/^nsave_[A-Za-z0-9_-]+$/.test(accountReference))
            throw new HttpError(400,'BAD_INPUT','Invalid nSave customer or canonical account reference');
          const organizations=await store.listManagerOrganizations(user.uid);
          if(!organizations.length)
            throw new HttpError(403,'NO_ORGANIZATION_ACCESS','No active manager organization grant');
          // Re-fetch the profile server-side and prove the selected canonical
          // account_reference belongs to this customer before calling Statements API.
          const customerProfile=await nsave.getCustomer(customerId);
          let binding;
          try{
            binding=verifyNsaveCustomerAccountBinding(customerProfile,{
              customerId,accountReference,statementAccountReference:accountReference
            });
          }catch{
            throw new HttpError(409,'NSAVE_ACCOUNT_REFERENCE_MISMATCH',
              'The selected account reference is not uniquely linked to this nSave customer. Refresh the profile and select the account reference supplied by nSave.');
          }
          const statement=await nsave.getStatement(binding.accountReference,{start:from,end:to});
          return send(res,200,{data:{source:'NSAVE_STATEMENTS_API',
            customerId,accountReference:binding.accountReference,issuerOrgId:organizations[0].issuerOrgId,
            from,to,statement,statementSchema:safeShape(statement),
            officialStatementReady:false,
            note:'Statement data retrieved. Use the validated generation action to issue a PDF.'}},origin);
        }
        if(req.method==='POST'&&url.pathname==='/v1/manager/nsave/customers/search'){
          const criteria=await readJson(req);
          return send(res,200,{data:await nsave.searchCustomer(criteria)},origin);
        }
        throw new HttpError(404,'NOT_FOUND','nSave customer route not found');
      }
      if(req.method==='GET'&&url.pathname==='/v1/manager/summary')
        return send(res,200,{data:await store.getManagerSummary(user.uid)},origin);
      if(req.method==='GET'&&url.pathname==='/v1/manager/statement-requests')
        return send(res,200,{data:await store.listManagerRequests(user.uid)},origin);
      if(req.method==='GET'&&url.pathname==='/v1/manager/customers'){
        const query=String(url.searchParams.get('query')||'').trim();
        if(!/^[A-Za-z0-9_-]{3,100}$/.test(query))
          throw new HttpError(400,'BAD_QUERY','Enter at least 3 characters of a customer ID');
        return send(res,200,{data:await store.searchManagerCustomers(user.uid,query)},origin);
      }
      if(req.method==='GET'&&url.pathname==='/v1/manager/managed-customers'){
        const query=String(url.searchParams.get('query')||'').trim();
        if(query.length>100||!/^[A-Za-z0-9 _.-]*$/.test(query))
          throw new HttpError(400,'BAD_QUERY','Invalid customer search');
        return send(res,200,{data:await store.listManagedCustomers(user.uid,query)},origin);
      }
      if(req.method==='POST'&&url.pathname==='/v1/manager/managed-customers'){
        const data=await readJson(req);
        const org=input(data,'issuerOrgId',100),displayName=input(data,'displayName',120);
        const email=data.email==null?'':String(data.email).trim();
        if(!/^[A-Za-z0-9_-]{1,100}$/.test(org)||
           displayName.length<2||/[<>\u0000-\u001f]/.test(displayName)||
           email.length>254||(email&&!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)))
          throw new HttpError(400,'BAD_INPUT','Check customer name, email and organization');
        const created=await store.createManagedCustomer(user.uid,org,displayName,email);
        if(!created)throw new HttpError(404,'NOT_FOUND','Issuer access not found');
        return send(res,201,{data:created},origin);
      }
      const managedEdit=/^\/v1\/manager\/managed-customers\/(cust_[a-f0-9]{32})$/.exec(url.pathname);
      if(req.method==='PATCH'&&managedEdit){
        const data=await readJson(req),displayName=input(data,'displayName',120);
        const email=data.email==null?'':String(data.email).trim();
        if(displayName.length<2||/[<>\u0000-\u001f]/.test(displayName)||
          email.length>254||(email&&!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)))
          throw new HttpError(400,'BAD_INPUT','Check customer name and email');
        const changed=await store.updateManagedCustomer(user.uid,managedEdit[1],displayName,email);
        if(!changed)throw new HttpError(404,'NOT_FOUND','Customer not found');
        return send(res,200,{data:changed},origin);
      }
      const managedArchive=/^\/v1\/manager\/managed-customers\/(cust_[a-f0-9]{32})\/archive$/.exec(url.pathname);
      if(req.method==='POST'&&managedArchive){
        const changed=await store.deactivateManagedCustomer(user.uid,managedArchive[1]);
        if(!changed)throw new HttpError(404,'NOT_FOUND','Customer not found');
        return send(res,200,{data:changed},origin);
      }
      if(req.method==='GET'&&url.pathname==='/v1/manager/audit-logs')
        return send(res,200,{data:await store.listManagerAudit(user.uid)},origin);
      const managerAccounts=/^\/v1\/manager\/customers\/([A-Za-z0-9_-]{1,100})\/accounts$/.exec(url.pathname);
      if(req.method==='GET'&&managerAccounts)
        return send(res,200,{data:await store.listManagerAccounts(user.uid,managerAccounts[1])},origin);
      const manager=/^\/v1\/manager\/customers\/([A-Za-z0-9_-]{1,100})\/statement-requests$/.exec(url.pathname);
      if(req.method==='POST'&&manager) {
        // Manager grants live only in the administrator-owned database table,
        // not in client-provided claims, JWT profile fields, or request bodies.
        if(!await store.isManager(user.uid))
          throw new HttpError(403,'FORBIDDEN','Organization manager access required');
        const data=await readJson(req),accountId=input(data,'accountId',100),period=validPeriod(data);
        if(!/^[a-zA-Z0-9_-]{1,100}$/.test(accountId))throw new HttpError(400,'BAD_ACCOUNT','Invalid account ID');
        const account=await store.findAccountForManager(manager[1],accountId,user.uid);
        if(!account)throw new HttpError(404,'NOT_FOUND','Account not found');
        if(account.verification_status!=='verified')
          throw new HttpError(409,'NOT_VERIFIED','Account is not issuer-verified');
        const request=await store.createRequest({
          requesterUid:user.uid,customerId:account.customer_id,accountId:account.id,
          issuerOrgId:account.issuer_org_id,...period
        });
        return send(res,202,{data:request},origin);
      }
      throw new HttpError(404,'NOT_FOUND','API route not found');
    }catch(error) {
      if(res.headersSent)return;
      if(error?.name==='SourceNotVerified')
        return send(res,409,{error:{code:'NOT_VERIFIED',message:'Account is not issuer-verified'}},origin);
      if(error instanceof HttpError)
        return send(res,error.status,{error:{code:error.code,message:error.message,
          ...(error.diagnostics?{diagnostics:error.diagnostics}:{})}},origin);
      if(error?.code==='NSAVE_SERVICE_TOKEN_REJECTED')
        return send(res,502,{error:{code:'NSAVE_SERVICE_TOKEN_REJECTED',
          message:"nSave rejected the service token. Check Render's NSAVE_SITE_SERVICE_TOKEN against Fly's LEDGER_SERVICE_TOKEN."}},origin);
      if(error?.code==='NSAVE_AUTH_FAILED')
        return send(res,502,{error:{code:error.code,message:error.upstreamStatus===403?
          'nSave denied access (403). Check Site token and manager key organization permissions.':
          'nSave authentication failed (401). Check that both API credentials are active and valid.'}},origin);
      if(error?.code==='UPSTREAM_RATE_LIMIT')
        return send(res,429,{error:{code:error.code,message:'nSave rate limit reached. Try again later.'}},origin);
      if(error?.code==='NSAVE_API_ERROR'){
        const allowedOperations=new Set(['statement','customer_profile','customer_search','customer_list']);
        const operation=allowedOperations.has(error.operation)?error.operation:'customer';
        const upstreamStatus=Number.isInteger(error.upstreamStatus)?error.upstreamStatus:null;
        const upstreamCode=typeof error.upstreamCode==='string'&&/^[A-Z][A-Z0-9_.-]{0,63}$/.test(error.upstreamCode)
          ?error.upstreamCode:null;
        const diagnostics={operation,...(upstreamStatus!==null?{upstreamStatus}:{}),
          ...(upstreamCode?{upstreamCode}:{})};
        logger.warn?.('nSave upstream request failed',diagnostics);
        if(operation==='statement'){
          const suffix=upstreamCode?'; code '+upstreamCode:'';
          return send(res,502,{error:{code:'NSAVE_STATEMENT_API_ERROR',
            message:'nSave rejected the statement request (HTTP '+(upstreamStatus??'unknown')+suffix+'). Verify the canonical account reference and reporting period.',
            diagnostics}},origin);
        }
        return send(res,502,{error:{code:'NSAVE_API_ERROR',
          message:'nSave '+operation.replaceAll('_',' ')+' API returned an error ('+(upstreamStatus??'unknown')+'). Contact the nSave administrator.',
          diagnostics}},origin);
      }
      if(error?.code==='42501'){
        logger.error('Statement audit database access denied (42501)');
        return send(res,503,{error:{code:'AUDIT_STORAGE_PERMISSION_DENIED',
          message:'Statement issuance was blocked because the database runtime lacks permission to record the audit event.'}},origin);
      }
      if(error?.code==='42P01'){
        logger.error('Statement audit table missing (42P01)');
        return send(res,503,{error:{code:'AUDIT_STORAGE_NOT_CONFIGURED',
          message:'Statement issuance was blocked because required audit storage is not configured.'}},origin);
      }
      logger.error('Statement API internal error',error?.name||'UnknownError',typeof error?.code==='string'?error.code:'');
      return send(res,503,{error:{code:'SERVICE_NOT_READY',message:'Issuer ledger service unavailable'}},origin);
    }
  };
}
