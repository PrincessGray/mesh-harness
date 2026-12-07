// Mounted in a disposable DSH headless profile with its Agent runner disabled.
// Only the model service is used. There is no Session, tool executor or workspace API.
export const name="mesh-readonly-answer";
export const inject=["llm","agentDefaultModel","appExit"];

export async function answerQuestion(llm,selection,prompt,signal){
  const response=new Map();
  let finished=false;
  const request={provider:selection.provider,model:selection.model,
    messages:[{role:"user",content:[{type:"text",text:prompt}]}],tools:[],signal};
  for await(const chunk of llm.stream(request)){
    if(chunk.type==="text-delta")response.set(chunk.index,(response.get(chunk.index)||"")+chunk.text);
    if(chunk.type==="block-end"&&chunk.block.type==="text")response.set(chunk.index,chunk.block.text);
    if(chunk.type==="finish"){
      finished=chunk.reason.kind==="stop";
      if(!finished)throw Error("DSH 只读模型请求未完成："+(chunk.reason.failure?.code||chunk.reason.kind));
    }
  }
  const text=[...response.values()].join("").trim();
  if(!finished||!text)throw Error("DSH 只读分支未返回正文");
  return text;
}

export function apply(ctx){
  const exit=ctx.get("appExit");
  async function run(){
    let stdin="";
    process.stdin.setEncoding("utf8");
    for await(const chunk of process.stdin)stdin+=chunk;
    const {prompt,model}=JSON.parse(stdin);
    if(typeof prompt!=="string"||!prompt.trim())throw Error("DSH 只读分支缺少问题");
    const selection=model??ctx.get("agentDefaultModel").currentSelection();
    const reply=await answerQuestion(ctx.get("llm"),selection,prompt,AbortSignal.timeout(80000));
    process.stdout.write(JSON.stringify({mesh_readonly:true,reply})+"\n",()=>exit(0));
  }
  run().catch(error=>{
    const errorCode=String(error.message).match(/^DSH 只读模型请求未完成：([\w-]+)$/)?.[1];
    process.stdout.write(JSON.stringify({mesh_readonly:true,error:errorCode||"BRANCH_FAILED"})+"\n",()=>exit(1));
  });
}
