'use strict';
// Shared Git transport and machine-readable porcelain contract. Never use a shell.
const {execFile,execFileSync}=require('node:child_process');
const path=require('node:path');
function options(opts={}) {return {encoding:'utf8',maxBuffer:opts.maxBuffer??64*1024*1024,timeout:opts.timeoutMs??20000,windowsHide:true,env:{...process.env,GIT_TERMINAL_PROMPT:'0',GIT_PAGER:'cat',GIT_OPTIONAL_LOCKS:'0'}};}
function gitError(error,stderr){const e=new Error(String(stderr||'').trim()||error.message||'git failed');e.name='GitError';e.code='GIT_FAILED';e.exitCode=typeof error.code==='number'?error.code:null;e.stderr=String(stderr||'');return e;}
function runGit(root,args,opts){return new Promise((resolve,reject)=>execFile('git',['-C',root,...args],options(opts),(e,out,err)=>e?reject(gitError(e,err)):resolve(out)));}
function runGitSync(root,args,opts){try{return execFileSync('git',['-C',root,...args],{...options(opts),stdio:['ignore','pipe','pipe']});}catch(e){throw gitError(e,e.stderr);}}
const conflict=code=>/^(DD|AU|UD|UA|DU|AA|UU)$/.test(code)||code.includes('U');
function changeState(code){if(conflict(code))return 'conflict';if(code==='??')return 'untracked';if(code.includes('D'))return 'deleted';if(code.includes('R'))return 'renamed';if(code.includes('A')||code.includes('C'))return 'added';if(code.includes('M')||code.includes('T'))return 'modified';return null;}
function parseStatusPorcelain(output){
 const result={branch:null,upstream:null,ahead:0,behind:0,gone:false,entries:[],staged:[],unstaged:[],untracked:[],conflicts:[]};
 const value=String(output||''), nul=value.includes('\0'), records=value.split(nul?'\0':'\n');
 for(let i=0;i<records.length;i++){
  const line=records[i];if(!line)continue;
  if(line.startsWith('## ')){const header=line.slice(3), bracket=header.indexOf(' ['); const branch=bracket<0?header:header.slice(0,bracket);const tail=bracket<0?'':header.slice(bracket+2);const [local,upstream]=branch.split('...');result.branch=local||null;result.upstream=upstream||null;result.gone=/gone/i.test(tail);result.ahead=Number(tail.match(/ahead (\d+)/)?.[1]||0);result.behind=Number(tail.match(/behind (\d+)/)?.[1]||0);continue;}
  if(line.length<4||line[2]!==' ')continue;
  const x=line[0],y=line[1],code=x+y;if(code==='!!')continue;
  let file=line.slice(3), origPath=null;
  if(/[RC]/.test(code)){if(nul){if(i+1>=records.length||!records[i+1])throw new Error('incomplete git rename record');origPath=records[++i];}else{const arrow=file.indexOf(' -> ');if(arrow>=0){origPath=file.slice(0,arrow);file=file.slice(arrow+4);}}}
  const entry={x,y,path:file,origPath};result.entries.push(entry);
  if(conflict(code))result.conflicts.push(entry);
  else if(code==='??')result.untracked.push(entry);
  else {if(x!==' ')result.staged.push(entry);if(y!==' ')result.unstaged.push(entry);}
 }
 return result;
}
function workspaceChanges(workspace,opts={}){
 const changes=Object.create(null);
 try{
  const root=runGitSync(workspace,['rev-parse','--show-toplevel'],opts).replace(/\r?\n$/,'');
  const status=parseStatusPorcelain(runGitSync(root,['status','--porcelain=v1','-z','-uall'],opts));
  for(const entry of status.entries){const relative=path.relative(path.resolve(workspace),path.resolve(root,entry.path));if(!relative||path.isAbsolute(relative)||relative==='..'||relative.startsWith('..'+path.sep))continue;const state=changeState(entry.x+entry.y);if(state)changes[relative.split(path.sep).join('/')]=state;}
  return {repo:true,changes};
 }catch(error){return {repo:false,changes,errorCode:error.code||'GIT_FAILED'};}
}
module.exports={runGit,runGitSync,parseStatusPorcelain,workspaceChanges,changeState};
