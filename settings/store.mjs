import { constants as fs } from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { randomBytes, createHmac } from 'node:crypto';
import { join } from 'node:path';
import { configure, parse, Problem } from './config.mjs';
import { fields } from './schema.mjs';

const limit = 1024*1024;
const conflict = () => new Problem(409,'文件已更新或正在保存。请重新读取配置后再编辑。');
const unsafe = () => new Problem(422,'请检查项目目录和 .env 的归属与权限。仅支持当前用户的普通单链接文件。');
const owned = stat => !process.getuid || stat.uid===process.getuid();

async function snapshot(path,key) {
  let info;
  try { info = await lstat(path); }
  catch (error) { if (error.code!=='ENOENT') throw error; }
  let source = '';
  if (info) {
    if (!info.isFile() || info.nlink!==1 || !owned(info) || info.size>limit) throw unsafe();
    const file = await open(path,fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !owned(stat) || stat.nlink!==1 || info.dev!==stat.dev || info.ino!==stat.ino) throw unsafe();
      const bytes = await file.readFile();
      if (bytes.length>limit) throw unsafe();
      try { source = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes); }
      catch { throw new Problem(422,'请将 .env 转为 UTF-8 后重试。'); }
    } finally { await file.close(); }
  }
  const revision = createHmac('sha256',key).update(info ? 'present:' : 'absent:').update(source).digest('hex');
  return {source,revision,exists:!!info,loose:!!(process.getuid && info && (info.mode & 0o077))};
}

async function writeNew(path,data) {
  const file = await open(path,'wx',0o600);
  try {
    try {
      if (process.getuid) await file.chmod(0o600);
      await file.writeFile(data);
      await file.sync();
    } finally { await file.close(); }
  } catch (error) { await unlink(path); throw error; }
}

export function createStore(root) {
  const path = join(root,'.env'), lock = path+'.settings.lock';
  const key = randomBytes(32);
  async function checkRoot() {
    const dir = await lstat(root);
    if (!dir.isDirectory() || !owned(dir) || (process.getuid && (dir.mode & 0o022))) throw unsafe();
  }
  async function inspect(body) {
    await checkRoot();
    const {source,revision,exists,loose} = await snapshot(path,key);
    if (body && body.revision!==revision) throw conflict();
    const doc = parse(source);
    const {state,changes} = configure(doc,root,body?.patch,body?.confirm===true);
    if (loose) state.warnings.push('现有 .env 权限过宽，保存后将限制为仅当前用户可读写。');
    return {view:{...state,revision,exists},source,changes,doc};
  }
  return {
    async load() { return (await inspect()).view; },
    async check(body) {
      // Preview the draft without requiring a save-only confirmation.
      const {view:{errors,warnings}} = await inspect({...body,confirm:true});
      if (body.patch.WECHAT_ENABLE_SEND===true || body.patch.WECHAT_DRY_RUN===false)
        warnings.push('此更改将放宽发送限制，保存时需要确认。');
      return {errors,warnings};
    },
    async save(body) {
      await checkRoot();
      let handle;
      try { handle = await open(lock,'wx',0o600); }
      catch (error) { if (error.code==='EEXIST') throw conflict(); throw error; }
      try {
        const {view,source,doc,changes} = await inspect(body);
        // Even the implicit default address may already have a stored credential.
        for (const [target,key] of [['OPENAI_BASE_URL','OPENAI_API_KEY'],['ASTRBOT_BASE_URL','ASTRBOT_API_KEY'],
          ['DSH_BASE_URL','DSH_API_KEY'],['DSH_PYTHON','DSH_API_KEY'],['MAIBOT_SOCKET','MAIBOT_SECRET'],
          ['AGY_SSH_HOST','AGY_SSH_KEY'],['WECHAT_DRIVER_URL','WECHAT_BRIDGE_TOKEN']]) {
          if (Object.hasOwn(changes,target) && doc.entries[key]?.value && !Object.hasOwn(changes,key) && body.confirm!==true)
            view.errors[target]='更改目标将沿用已有凭据，请核实新目标并确认';
        }
        if (Object.keys(view.errors).length) return {rejected:true,errors:view.errors,warnings:view.warnings};
        if (!Object.keys(changes).length) throw new Problem(400,'没有要保存的修改。');
        // Persist safe delivery settings on first creation, even if the UI defaults were untouched.
        const write = view.exists ? {...changes} : {WECHAT_ENABLE_SEND:false,WECHAT_DRY_RUN:true,BACKEND:'mock',...changes};
        // The independent driver cannot see an implicit UI default. Materialize missing
        // video choices together only when the user edits that section.
        if (Object.keys(changes).some(k=>fields[k].page==='video')) {
          for (const [k,f] of Object.entries(fields))
            if (f.page==='video' && !doc.entries[k]) write[k]=view.values[k];
        }
        const next = doc.render(write);
        if (Buffer.byteLength(next)>limit) throw new Problem(413,'配置文件不能超过 1 MiB。');
        const result = parse(next);
        for (const [k,v] of Object.entries(write)) {
          const expected=typeof v==='boolean' && k!=='WECHAT_DRY_RUN' ? String(Number(v)) : String(v);
          if (result.entries[k]?.value!==expected) throw new Problem(422,'无法安全编码此配置。');
        }
        const stamp = Date.now()+'-'+randomBytes(12).toString('hex');
        const temp = path+'.'+stamp+'.tmp', backup = path+'.'+stamp+'.bak';
        await writeNew(temp,next);
        let committed = false;
        try {
          if (view.exists) await writeNew(backup,source);
          if ((await snapshot(path,key)).revision!==view.revision) throw conflict();
          await rename(temp,path);
          committed = true;
          if (process.platform==='linux') {
            const dir = await open(root,'r');
            try { await dir.sync(); } finally { await dir.close(); }
          }
        } finally { if (!committed) await unlink(temp); }
        const saved = await inspect();
        if (saved.source!==next) throw conflict();
        return {...saved.view,backedUp:view.exists};
      } finally {
        try { await handle.close(); } finally { await unlink(lock); }
      }
    }
  };
}
