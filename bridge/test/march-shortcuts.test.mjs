import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { Writable } from 'node:stream';
import { handleLocalCommand } from '../src/commands.mjs';

const owner = '8000000700';
const wx = 'wxid_demo_contact_1';
const config = { toolsEnabled: true, marchScript: 'tool.fixture', adminIds: new Set([owner]), adminWxIds: new Set([wx]) };
function command(text, authorized = true) {
  const userId = authorized ? owner : '12345';
  const senderId = authorized ? wx : 'wxid_unknown';
  return handleLocalCommand({
    config, text, msg: { userId, sessionKey: 'private:' + userId, isGroup: false },
    evt: { senderId, chatId: senderId, isGroup: false },
  });
}

test('only exact March shortcuts launch the local tool and only for the owner', async t => {
  const script = config.marchScript;
  const payloads = [];
  const exists = fs.existsSync;
  let installed = true;
  t.mock.method(fs, 'existsSync', path => path === script ? installed : exists(path));
  t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    assert.equal(file, 'python3');
    assert.deepEqual(args, [script]);
    return { stdin: new Writable({ write(chunk, encoding, done) {
      payloads.push(JSON.parse(chunk.toString()));
      done();
      callback(null, '  真实回执\n');
    } }) };
  });
  for (const [text, action] of [
    ['/三月七状态', 'status'], ['/m7 状态', 'status'], ['/m7a 战报', 'report'],
    ['/三月七帮助', 'help'], ['/m7 停止', 'stop'], ['/m7', 'help'],
  ]) {
    assert.match(await command(text, false), /仅限主人/);
    assert.equal(await command(text), '真实回执');
    assert.deepEqual(payloads.splice(0), [{ action }]);
  }
  for (const text of ['三月七进度', '改刷信用点', '开一把差分宇宙', '/m7 每天刷完日常自动跑差分宇宙',
    '/三月七停止再重开', '/m7 状态\n停止', '三月七的剧情怎么样？']) {
    assert.equal(await command(text), null);
  }
  installed = false;
  assert.equal(await command('/三月七状态'), null);
  assert.deepEqual(payloads, []);
});
