import assert from 'node:assert/strict';
import test from 'node:test';
import { extractNextStepSuggestions } from '../web/suggestions.js';

test('从「下一步建议」列表提取多条清洗后的建议', () => {
  const reply = `
改动已完成，测试全部通过。

### 下一步建议
1. **补充集成测试**：覆盖远程 SSH 断线重连场景
2. 把本次改动合并进 main 并重启服务
3. 顺手更新 README 里的功能截图
`;
  const list = extractNextStepSuggestions(reply);
  assert.equal(list.length, 3);
  assert.equal(list[0], '补充集成测试：覆盖远程 SSH 断线重连场景');
  assert.equal(list[1], '把本次改动合并进 main 并重启服务');
  assert.equal(list[2], '顺手更新 README 里的功能截图');
});

test('从英文 Next steps 小节提取并忽略代码块内容', () => {
  const reply = `
Updated the config loader.

\`\`\`bash
git status
npm test
\`\`\`

## Next steps
- Run the privacy audit script
- Open a pull request for review
`;
  const list = extractNextStepSuggestions(reply);
  assert.deepEqual(list, ['Run the privacy audit script', 'Open a pull request for review']);
});

test('从中文结尾提议问句转换为用户指令', () => {
  const reply = '排查完了，是缓存键没有包含机器名导致的。需要我顺手帮你把修复代码写上并跑一下测试吗？';
  const list = extractNextStepSuggestions(reply);
  assert.equal(list.length, 1);
  assert.equal(list[0], '帮我把修复代码写上并跑一下测试');
});

test('从英文结尾提议问句转换为 Please 开头指令', () => {
  const reply = 'I found two unused imports in server/index.mjs. Would you like me to clean them up and run the tests?';
  const list = extractNextStepSuggestions(reply);
  assert.equal(list.length, 1);
  assert.equal(list[0], 'Please clean them up and run the tests');
});

test('遇到未解决的报错给出克制兜底，普通干净回复不强行生成', () => {
  assert.deepEqual(
    extractNextStepSuggestions('运行 npm test 时报错：TypeError: Cannot read properties of undefined'),
    ['帮我定位原因并修复'],
  );
  assert.deepEqual(extractNextStepSuggestions('好的，没问题，端口是 3456。'), []);
});
