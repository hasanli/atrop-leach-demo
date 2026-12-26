const e=`/app/api/src`,t=(e,t=[])=>self.postMessage(e,t);async function n(t,n){let r=await fetch(n);if(!r.ok)throw Error(`${n}: ${r.status}`);t.unpackArchive(await r.arrayBuffer(),`zip`,{extractDir:e})}async function r(r){t({progress:`Loading Python…`});let{loadPyodide:i}=await import(
/* @vite-ignore */
`${r}pyodide.mjs`),a=await i({indexURL:r});return t({progress:`Loading the numerical libraries…`}),await a.loadPackage([`numpy`,`scipy`,`pydantic`],{checkIntegrity:!1}),t({progress:`Loading the model…`}),await n(a,`${r}model.zip`),{python:a,answer:a.runPython(`
import sys
sys.path.insert(0, "${e}")
from atrop_api import in_process
in_process.without_threads()

async def answer(method, target, body):
    status, kind, content = await in_process.answer(method, target, body.to_py().tobytes())
    return status, kind, content
answer
`)}}let i;const a=/* @__PURE__ */ new Set;async function o(e,t,r){let i=async(e,t)=>{a.has(e)||(await t(),a.add(e))},o=/\/export/.test(r);(o||r.includes(`read-workbook`))&&await i(`files`,()=>n(e,`${t}files.zip`)),o&&await i(`figures`,()=>e.loadPackage([`matplotlib`],{checkIntegrity:!1}))}async function s(e){try{i??=r(e.base);let{python:n,answer:a}=await i.catch(e=>{throw i=void 0,e});await o(n,e.base,e.target);let s=await a(e.method,e.target,new Uint8Array(e.body??/* @__PURE__ */ new ArrayBuffer(0))),[c,l,u]=s.toJs();s.destroy();let d=u.slice().buffer;t({id:e.id,status:c,type:l,body:d},[d])}catch(n){t({id:e.id,error:String(n)})}}let c=Promise.resolve();self.onmessage=e=>{c=c.then(()=>s(e.data))};