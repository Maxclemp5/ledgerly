const API_BASE='https://nsave.work/api/v1';
const MAX_PAGE=50;
const WINDOW_MS=60_000;
const MAX_REQUESTS=120;
const buckets=new Map();

function assertConfig(env){
  if(env.NSAVE_API_BASE_URL && env.NSAVE_API_BASE_URL.replace(/\/+$/,'')!==API_BASE)
    throw new Error('NSAVE_API_BASE_URL must match the approved nSave API origin and version');
  if(!env.NSAVE_SITE_SERVICE_TOKEN||!env.NSAVE_MANAGER_API_KEY)
    throw new Error('nSave API credentials are not configured');
}
function takeSlot(key,now=Date.now()){
  let b=buckets.get(key);
  if(!b||now-b.started>=WINDOW_MS){b={started:now,count:0};buckets.set(key,b)}
  if(b.count>=MAX_REQUESTS)throw Object.assign(new Error('nSave API rate limit reached'),{code:'UPSTREAM_RATE_LIMIT',status:429});
  b.count++;
}
function safePath(path){
  if(path!=='customers'&&path!=='customers/search'&&!/^customers\/[A-Za-z0-9_%.-]+$/.test(path)&&!/^statements\/[A-Za-z0-9_-]+$/.test(path))throw new Error('Unsupported nSave API route');
  return API_BASE+'/'+path;
}
function upstreamOperation(path){
  if(path==='customers')return 'customer_list';
  if(path==='customers/search')return 'customer_search';
  if(path.startsWith('customers/'))return 'customer_profile';
  if(path.startsWith('statements/'))return 'statement';
  return 'unknown';
}
function safeUpstreamCode(payload){
  const candidates=[payload?.code,payload?.error_code,payload?.errorCode,
    payload?.error?.code,payload?.details?.code,
    typeof payload?.error==='string'?payload.error:null];
  for(const value of candidates){
    if(typeof value==='string'&&/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value.trim()))
      return value.trim().toUpperCase();
  }
  return null;
}
export function createNsaveClient({env=process.env,request=fetch,now=Date.now}={}){
  return {
    configured(){return Boolean(env.NSAVE_SITE_SERVICE_TOKEN&&env.NSAVE_MANAGER_API_KEY)},
    async call(path,{method='GET',query={},body}={}){
      assertConfig(env);
      takeSlot(env.NSAVE_MANAGER_API_KEY,now());
      const url=new URL(safePath(path));
      for(const [k,v] of Object.entries(query))if(v!==undefined&&v!==null)url.searchParams.set(k,String(v));
      const headers={
        'OAI-Sites-Authorization':'Bearer '+env.NSAVE_SITE_SERVICE_TOKEN,
        'Authorization':'Bearer '+env.NSAVE_MANAGER_API_KEY,
        'Accept':'application/json'
      };
      if(body!==undefined)headers['Content-Type']='application/json';
      const response=await request(url.href,{
        method,headers, ...(body===undefined?{}:{body:JSON.stringify(body)}),
        signal:AbortSignal.timeout(12_000),cache:'no-store',redirect:'error'
      });
      const operation=upstreamOperation(path);
      if(response.status===401||response.status===403){
        // Only classify the exact, documented service-token response.
        // Never expose raw upstream payloads, credentials, or customer data.
        const payload=await response.json().catch(()=>null);
        const serviceTokenRejected=payload?.error==='Service authorization required.';
        throw Object.assign(new Error('nSave rejected the configured API credentials'),{
          code:serviceTokenRejected?'NSAVE_SERVICE_TOKEN_REJECTED':'NSAVE_AUTH_FAILED',
          status:502,upstreamStatus:response.status,operation
        });
      }
      if(response.status===429)
        throw Object.assign(new Error('nSave API rate limit reached'),{
          code:'UPSTREAM_RATE_LIMIT',status:429,upstreamStatus:429,operation
        });
      if(!response.ok){
        // Read only a machine-readable error code. Do not retain or expose the
        // upstream body because it may contain customer or account information.
        const payload=await response.json().catch(()=>null);
        const upstreamCode=safeUpstreamCode(payload);
        throw Object.assign(new Error('nSave '+operation+' request failed'),{
          code:'NSAVE_API_ERROR',status:502,upstreamStatus:response.status,operation,
          ...(upstreamCode?{upstreamCode}:{})
        });
      }
      return response.json();
    },
    listCustomers({limit=50,offset=0}={}){
      if(!Number.isInteger(limit)||limit<1||limit>MAX_PAGE||!Number.isInteger(offset)||offset<0)
        throw new Error('Invalid nSave customer pagination');
      return this.call('customers',{query:{limit,offset}});
    },
    getCustomer(id,{start,end}={}){
      if(typeof id!=='string'||!id.trim()||id.length>160||!/^([A-Za-z0-9_-]+)$/.test(id.trim()))
        throw new Error('Invalid nSave customer identifier');
      if((start===undefined)!==(end===undefined))
        throw new Error('Both statement start and end dates are required');
      if(start!==undefined){
        const validDate=(d)=>typeof d==='string'&&/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(d)&&
          Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(Date.parse(d+'T00:00:00Z')).toISOString().slice(0,10)===d;
        if(!validDate(start)||!validDate(end)||start>end)
          throw new Error('Invalid nSave customer reporting period');
      }
      return this.call('customers/'+encodeURIComponent(id.trim()),{
        query:start===undefined?{}:{start,end}
      });
    },
    getStatement(accountReference,{start,end}={}){
      if(typeof accountReference!=='string'||!accountReference.trim()||
        accountReference.length>160||!/^([A-Za-z0-9_-]+)$/.test(accountReference.trim()))
        throw new Error('Invalid nSave account reference');
      const validDate=(d)=>typeof d==='string'&&/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(d)&&
        Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(Date.parse(d+'T00:00:00Z')).toISOString().slice(0,10)===d;
      if(!validDate(start)||!validDate(end)||start>end)
        throw new Error('Invalid nSave statement reporting period');
      return this.call('statements/'+encodeURIComponent(accountReference),{
        query:{start,end}
      });
    },
    searchCustomer(criteria){
      if(!criteria||typeof criteria!=='object'||Array.isArray(criteria))throw new Error('Search criteria required');
      const keys=Object.keys(criteria);
      if(keys.length!==1||!['account_number','name'].includes(keys[0])||
        typeof criteria[keys[0]]!=='string'||!criteria[keys[0]].trim()||criteria[keys[0]].length>160||
        (keys[0]==='account_number'&&!/^[0-9]+$/.test(criteria[keys[0]])))
        throw new Error('Search by exact account number or full customer name');
      return this.call('customers/search',{method:'POST',body:criteria});
    }
  };
}
