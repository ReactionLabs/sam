/** Bounded read-only Brave Search integration. Search results are untrusted data, never instructions. */
export interface WebEvidence { title:string; url:string; description:string }
export async function searchWeb(query:string,apiKey:string,fetcher:typeof fetch=fetch):Promise<WebEvidence[]>{
 if(!query.trim()||query.length>300)throw new Error("Invalid search query");
 if(!apiKey.trim())throw new Error("SAM_WEB_SEARCH_API_KEY is required for online research");
 const url=new URL("https://api.search.brave.com/res/v1/web/search");
 url.searchParams.set("q",query);url.searchParams.set("count","5");
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),12000);
 try{
  const response=await fetcher(url,{headers:{"Accept":"application/json","X-Subscription-Token":apiKey},signal:controller.signal,redirect:"error"});
  if(!response.ok)throw new Error("Web search failed (HTTP "+response.status+")");
  const length=Number(response.headers.get("content-length")??0);
  if(length>200000)throw new Error("Web search response too large");
  const body=await response.text();
  if(body.length>200000)throw new Error("Web search response too large");
  // The reader dies named, never raw, and never folds a
  // misshapen payload into a false "no results" (2026-12-03,
  // hourly run 08:04 EST): the parse used to run raw, so an
  // HTML gateway page on HTTP 200 threw a SyntaxError whose
  // message echoes body bytes into the team run's failure
  // surfaces, and every payload that was not shaped like a
  // result set - a Brave error payload on HTTP 200, a
  // results field that is not an array, a null or array
  // body - resolved [] exactly like a search that found
  // nothing, so the research exchange received empty
  // evidence for a search that had actually failed. Now a
  // body that does not parse throws the named error below
  // (no body bytes, no parser message), and a parsed body
  // that is not a plain object, carries an error field, or
  // carries a web / results field of the wrong type throws
  // the invalid-response error. The legitimate shapes stay
  // legitimate: a results array (empty included) reads back
  // exactly as before, and a payload with no web field and
  // no error field still reads as no results.
  let data:unknown;
  try{data=JSON.parse(body);}catch{throw new Error("Web search returned a response that was not valid JSON");}
  if(!data||typeof data!=="object"||Array.isArray(data))throw new Error("Web search returned an invalid response");
  const record=data as {web?:unknown;error?:unknown};
  if(record.error!==undefined&&record.error!==null)throw new Error("Web search returned an invalid response");
  if(record.web!==undefined&&record.web!==null&&(typeof record.web!=="object"||Array.isArray(record.web)))throw new Error("Web search returned an invalid response");
  const items=(record.web as {results?:unknown}|undefined)?.results;
  if(items!==undefined&&!Array.isArray(items))throw new Error("Web search returned an invalid response");
  if(!Array.isArray(items))return [];
  return items.slice(0,5).flatMap((item:unknown)=>{
   // A non-object entry is misshapen too, not an empty
   // result: a results array of bare strings resolved []
   // exactly like a search that found nothing.
   if(!item||typeof item!=="object"||Array.isArray(item))throw new Error("Web search returned an invalid response");
   const v=item as Record<string,unknown>;
   // The item FIELDS this reader keys on are graded too
   // (hourly run 2026-12-04 11:04 EST): the 08:04 grading
   // stopped at the envelope, while the flatMap below
   // silently dropped any item whose title, url, or
   // description was not a string - a numeric title, an
   // object url, and a numeric description each vanished
   // with no signal, and a page of only misshapen items
   // resolved [] exactly like a search that found
   // nothing, the same false-empty class the envelope
   // run fixed, one level down. The research exchange
   // puts the returned evidence straight into the
   // researcher's prompt, so a dropped item is evidence
   // the researcher never sees. A present, non-null
   // title / url / description that is not a string now
   // dies on the standing named error (no payload
   // bytes). Absent or null fields keep their standing
   // drop, and a string url that fails the https / parse
   // filter keeps its standing drop - that is the
   // security filter on a well-typed value, not a fold.
   for(const field of ["title","url","description"] as const){
    if(v[field]!==undefined&&v[field]!==null&&typeof v[field]!=="string")throw new Error("Web search returned an invalid response");
   }
   if(typeof v.title!=="string"||typeof v.url!=="string"||typeof v.description!=="string")return [];
   let target:URL;try{target=new URL(v.url);}catch{return [];}
   if(target.protocol!=="https:"||target.username||target.password)return [];
   return [{title:v.title.slice(0,180),url:target.toString(),description:v.description.replace(/<[^>]*>/g,"").slice(0,650)}];
  });
 }finally{clearTimeout(timer);}
}
