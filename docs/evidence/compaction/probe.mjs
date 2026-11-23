import http from "node:http"; import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { spawn } from "node:child_process";
const CLI="/home/deepjyoti/.pi/agent/install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent/dist/cli.js";
const TARGET=150000, DEF=16384; const reserve=(w)=>Math.max(DEF,w-TARGET);
async function probe(window,tokens,override){
 const reqs=[]; let turn=0;
 const srv=http.createServer((q,r)=>{let b="";q.on("data",d=>b+=d);q.on("end",()=>{const body=JSON.parse(b);const txt=JSON.stringify(body.messages);const isSum=!(body.tools?.length);reqs.push({isSum,txt});
  r.writeHead(200,{"content-type":"text/event-stream"});const ev=(delta,f=null,usage)=>r.write("data: "+JSON.stringify({id:"c",object:"chat.completion.chunk",created:1,model:"fake",choices:[{index:0,delta,finish_reason:f}],...(usage?{usage}:{})})+"\n\n");
  if(isSum){ev({role:"assistant",content:"## Goal\nsummary text"});ev({},"stop",{prompt_tokens:100,completion_tokens:10,total_tokens:110});}
  else if(turn===0){turn++;ev({role:"assistant",content:""});for(let i=0;i<4;i++)ev({tool_calls:[{index:i,id:"a"+i,type:"function",function:{name:"read",arguments:JSON.stringify({path:"b"+i+".txt"})}}]});ev({},"tool_calls",{prompt_tokens:2000,completion_tokens:10,total_tokens:2010});}
 else if(turn===1){turn++;ev({role:"assistant",content:""});ev({tool_calls:[{index:0,id:"c0",type:"function",function:{name:"read",arguments:JSON.stringify({path:"a.txt"})}}]});ev({},"tool_calls",{prompt_tokens:tokens-10,completion_tokens:10,total_tokens:tokens});}
 else{ev({role:"assistant",content:"finished"});ev({},"stop",{prompt_tokens:500,completion_tokens:5,total_tokens:505});}
  r.write("data: [DONE]\n\n");r.end();});});
 await new Promise(r=>srv.listen(0,"127.0.0.1",r)); const d=fs.mkdtempSync(path.join(os.tmpdir(),"cmp-"));const ag=d+"/ag",wd=d+"/wd";fs.mkdirSync(ag);fs.mkdirSync(wd);fs.writeFileSync(wd+"/a.txt","tiny");for(let i=0;i<4;i++)fs.writeFileSync(wd+"/b"+i+".txt",("line "+i+" some text\n").repeat(1900));
 fs.writeFileSync(ag+"/models.json",JSON.stringify({providers:{fake:{baseUrl:`http://127.0.0.1:${srv.address().port}/v1`,apiKey:"x",api:"openai-completions",models:[{id:"fake",contextWindow:window,maxTokens:16000}]}}}));
 fs.writeFileSync(ag+"/settings.json",JSON.stringify(override?{compaction:{modelOverrides:{"fake/fake":{reserveTokens:reserve(window)}}}}:{}));
 const p=spawn(process.execPath,[CLI,"--mode","rpc","--no-session","-ne","-ns","-np","-nc","-na","--no-mcp","--model","fake/fake","--tools","read"],{cwd:wd,env:{PATH:process.env.PATH,HOME:d,PI_CODING_AGENT_DIR:ag,PI_OFFLINE:"1",PI_TELEMETRY:"0"}});
 const ev=[];let buf="";const t0=Date.now();await new Promise(res=>{const to=setTimeout(res,30000);p.stdout.on("data",x=>{buf+=x;let i;while((i=buf.indexOf("\n"))>=0){const l=buf.slice(0,i);buf=buf.slice(i+1);try{const e=JSON.parse(l);ev.push(e);if(e.type==="agent_settled"){clearTimeout(to);res();}}catch{}}});p.stdin.write(JSON.stringify({type:"prompt",message:"TASKMARK-7731 read a.txt"})+"\n");});
 p.stdin.end();await new Promise(r=>p.once("exit",r));srv.closeAllConnections();srv.close();fs.rmSync(d,{recursive:true,force:true});
 const cs=ev.find(e=>e.type==="compaction_start"),ce=ev.find(e=>e.type==="compaction_end");const after=reqs.filter(r=>!r.isSum).at(-1);
 return {window,tokens,override,compacted:!!cs,reason:cs?.reason,err:ce?.errorMessage,settled:ev.some(e=>e.type==="agent_settled"),modelReqs:reqs.filter(r=>!r.isSum).length,sumReqs:reqs.filter(r=>r.isSum).length,requests:reqs.map(r=>r.isSum?"SUM":"model").join(">"),taskInNextReq:after.txt.includes("TASKMARK-7731"),ms:Date.now()-t0};}
for(const c of [[272000,160000,false],[272000,255000,false],[272000,149000,true],[272000,151000,true],[500000,149000,true],[500000,151000,true],[128000,110000,true],[128000,113000,true]])console.log(JSON.stringify(await probe(...c)));
