'use strict';
const path=require('node:path');
const js=new Set(['ts','tsx','js','jsx','mjs','cjs','vue','svelte']);
const supported=new Set([...js,'py','go','rs']);
function context(root, byPath, readConfig) {
  const modules = new Map(), checked = new Set();
  for (const file of byPath.keys()) {
    if (path.extname(file) !== ".go") continue;
    let dir = path.dirname(file);
    while (dir === root || dir.startsWith(root + path.sep)) {
      if (modules.has(dir)) break;
      if (!checked.has(dir)) {
        checked.add(dir);
        const text = typeof readConfig === "function" ? readConfig(path.join(dir, "go.mod")) : null;
        const match = typeof text === "string" && /^\s*module\s+([^\s]+)\s*$/m.exec(text);
        if (match) { modules.set(dir, match[1].replace(/^"|"$/g, "")); break; }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return { root, byPath, modules };
}
function python(source,file,index){const specs=[];const add=(name,relative,child)=>specs.push({name,relative,child});for(const line of source.split(/\r?\n/)){const l=line.replace(/#.*$/,'');let m=/^\s*from\s+([.\w]+)\s+import\s+(.+)$/.exec(l);if(m){const name=m[1],rel=(name.match(/^\.+/)||[''])[0].length;add(name.slice(rel),rel,m[2].replace(/[()]/g,'').split(',').map(s=>s.trim().split(/\s+/)[0]).filter(s=>/^\w+$/.test(s)));continue;}m=/^\s*import\s+(.+)$/.exec(l);if(m)for(const item of m[1].split(',')){const name=item.trim().split(/\s+/)[0];if(/^[\w.]+$/.test(name))add(name,0,[]);}}
const out=[];for(const {name,relative,child} of specs){let base=index.root;if(relative){base=path.dirname(file);for(let n=1;n<relative;n++)base=path.dirname(base);if(base===index.root||!base.startsWith(index.root+path.sep)){out.push({kind:'unresolved'});continue;}}const target=path.join(base,...name.split('.').filter(Boolean));const found=new Set();const get=p=>{for(const f of [p+'.py',path.join(p,'__init__.py')])if(index.byPath.has(f)){found.add(f);break;}};if(name)get(target);for(const sub of child)get(path.join(target,sub));if(found.size)out.push({kind:'local',files:[...found]});else out.push({kind:relative?'unresolved':'external'});}return out;}
function go(source,file,index){const out=[];const lines=source.replace(/\/\*[\s\S]*?\*\//g,'').split(/\r?\n/);let block=false;const specs=[];for(let l of lines){l=l.trim();if(/^import\s*\(/.test(l)){block=true;l=l.replace(/^import\s*\(/,'');}else if(/^import\s+/.test(l))l=l.replace(/^import\s+/,'');else if(!block)continue;const m=/^(?:[\w.]+\s+)?"([^"\n]+)"/.exec(l.trim());if(m)specs.push(m[1]);if(block&&/\)\s*(?:\/\/.*)?$/.test(l))block=false;}const own=[...index.modules].filter(([d])=>file.startsWith(d+path.sep)).sort((a,b)=>b[0].length-a[0].length)[0];
// The file list is materialised once and indexed by directory: re-listing every
// path per import specifier made the Go walk O(imports × files).
const goFiles=own?[...index.byPath.keys()].filter(p=>p.endsWith('.go')&&!p.endsWith('_test.go')):[];const byDir=new Map();for(const p of goFiles){const d=path.dirname(p);if(!byDir.has(d))byDir.set(d,[]);byDir.get(d).push(p);}
for(const spec of new Set(specs)){if(!own||!(spec===own[1]||spec.startsWith(own[1]+'/'))){out.push({kind:'external'});continue;}const dir=path.join(own[0],spec.slice(own[1].length));const files=byDir.get(dir)||[];out.push(files.length?{kind:'local',files}:{kind:'unresolved'});}return out;}
function rust(source,file,index){const out=[];const stem=path.basename(file,'.rs');const base=['lib','main','mod'].includes(stem)?path.dirname(file):path.join(path.dirname(file),stem);for(const m of source.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/gm)){const target=[path.join(base,m[1]+'.rs'),path.join(base,m[1],'mod.rs')].filter(f=>index.byPath.has(f));out.push(target.length===1?{kind:'local',files:target}:{kind:'unresolved'});}return out;}
function dependencies(source,file,index){const ext=path.extname(file).slice(1);return ext==='py'?python(source,file,index):ext==='go'?go(source,file,index):ext==='rs'?rust(source,file,index):null;}
module.exports={js,supported,context,dependencies};
