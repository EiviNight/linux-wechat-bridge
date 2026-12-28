import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { Problem } from './config.mjs';
import { createStore } from './store.mjs';

const project = fileURLToPath(new URL('../',import.meta.url));
const files = {'/':['index.html','text/html'],'/app.js':['app.js','text/javascript'],'/style.css':['style.css','text/css']};
const headers = {
  'Cache-Control':'no-store',
  'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'",
  'X-Content-Type-Options':'nosniff',
  'X-Frame-Options':'DENY',
  'Cross-Origin-Resource-Policy':'same-origin',
  'Cross-Origin-Opener-Policy':'same-origin',
  'Referrer-Policy':'no-referrer',
  'Permissions-Policy':'camera=(), microphone=(), geolocation=()',
};
const deny = () => { throw new Problem(403,'入口无效，请重新打开当前终端中的完整链接。'); };
const bad = () => { throw new Problem(400,'无效请求。'); };
const record = v => v!==null && typeof v==='object' && !Array.isArray(v);

async function payload(req,load) {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) bad();
  const chunks = [];
  let size = 0;
  for await (const part of req) {
    if ((size+=part.length)>256*1024) throw new Problem(413,'提交内容过大。');
    chunks.push(part);
  }
  let body;
  try { body = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))); }
  catch { bad(); }
  if (!record(body)) bad();
  if (load ? Object.keys(body).length : (
      Object.keys(body).some(k=>!['revision','patch','confirm'].includes(k)) ||
      typeof body.revision!=='string' || !record(body.patch) ||
      (Object.hasOwn(body,'confirm') && typeof body.confirm!=='boolean'))) bad();
  return body;
}

export async function start(root=project) {
  const store = createStore(await realpath(root));
  const token = randomBytes(32).toString('hex'), auth = Buffer.from('Bearer '+token);
  const assets = new Map();
  for (const [route,[name,mime]] of Object.entries(files))
    assets.set(route,[await readFile(new URL('./public/'+name,import.meta.url)),mime]);
  const server = createServer({requestTimeout:15000,headersTimeout:10000},async (req,res)=>{
    function reply(status,data,type='application/json') {
      res.writeHead(status,{...headers,'Content-Type':type+'; charset=utf-8'});
      res.end(Buffer.isBuffer(data)?data:JSON.stringify(data));
    }
    try {
      const host = '127.0.0.1:'+server.address().port;
      const origin = 'http://'+host;
      if (req.headers.host!==host || req.headersDistinct.host?.length!==1 ||
          req.headers.origin && req.headers.origin!==origin) deny();
      if (req.method==='GET' && assets.has(req.url)) return reply(200,...assets.get(req.url));
      if (req.method!=='POST' || !['/api/load','/api/check','/api/save'].includes(req.url))
        return reply(404,{message:'无此接口。'});
      const actual = Buffer.from(req.headers.authorization || '');
      if (req.headers.origin!==origin || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site']!=='same-origin') ||
          actual.length!==auth.length || !timingSafeEqual(actual,auth)) deny();
      const op = req.url.slice(5);
      const data = await store[op](await payload(req,op==='load'));
      reply(data.rejected ? 422 : 200,data);
    } catch (error) {
      if (res.destroyed || res.headersSent) return;
      if (error instanceof Problem) reply(error.status,{message:error.message});
      else reply(500,{message:'文件操作未能确认。请检查项目目录、权限与剩余空间，然后重新读取。'});
    }
  });
  server.on('clientError',(_,socket)=>socket.destroy());
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {server,url:'http://127.0.0.1:'+server.address().port+'/#'+token};
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length && (args.length!==2 || args[0]!=='--project-dir' || !args[1])) {
    console.error('用法：node settings/server.mjs [--project-dir 临时项目目录]');
    process.exitCode = 1;
  } else {
    try {
      const {url} = await start(args[1]);
      console.log('本机设置入口（请保密，刷新后需重新打开，Ctrl+C 关闭）\n'+url);
    } catch {
      console.error('设置服务启动失败，请检查项目目录、静态文件与回环网络。');
      process.exitCode = 1;
    }
  }
}
